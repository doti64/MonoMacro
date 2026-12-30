//! Finds spots of a color in a picture.

use monomacro_core::modules::{Pick, Shade};
use monomacro_core::picture::Picture;

/// Spots that a search describes. All of them are counted.
pub const MAX_SPOTS: usize = 1000;
/// Spots to keep while searching, before the worse half is dropped.
const KEEP: usize = 20_000;

/// Connected pixels of the color, also across corners.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Spot {
    /// The pixel of the spot that is nearest to the middle of its box.
    pub x: u32,
    pub y: u32,
    pub pixels: u64,
    pub left: u32,
    pub top: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Found {
    pub count: u64,
    /// The best first.
    pub spots: Vec<Spot>,
}

/// A row of matching pixels, from `start` up to but not including `end`.
#[derive(Clone, Copy)]
struct Run {
    start: u32,
    end: u32,
    blob: usize,
}

#[derive(Clone, Copy)]
struct Blob {
    pixels: u64,
    left: u32,
    right: u32,
    top: u32,
    bottom: u32,
    /// Somewhere in it.
    seed: (u32, u32),
}

impl Blob {
    fn join(&mut self, other: &Blob) {
        self.pixels += other.pixels;
        self.left = self.left.min(other.left);
        self.right = self.right.max(other.right);
        self.top = self.top.min(other.top);
        self.bottom = self.bottom.max(other.bottom);
    }
}

/// Marks the pixels of a row that have the color.
fn mark(picture: &Picture, y: u32, shade: Shade, out: &mut [bool]) {
    let start = y as usize * picture.width as usize * 4;
    let row = &picture.rgba[start..start + picture.width as usize * 4];
    let ([r, g, b], limit) = (shade.rgb, shade.limit);
    for (p, hit) in row.chunks_exact(4).zip(out) {
        *hit = (p[0].abs_diff(r) <= limit) & (p[1].abs_diff(g) <= limit) & (p[2].abs_diff(b) <= limit);
    }
}

/// How many pixels have the color.
pub fn measure(picture: &Picture, shade: Shade) -> u64 {
    let mut row = vec![false; picture.width as usize];
    let mut count = 0;
    for y in 0..picture.height {
        mark(picture, y, shade, &mut row);
        count += row.iter().map(|hit| u64::from(*hit)).sum::<u64>();
    }
    count
}

fn root(parents: &mut [usize], mut i: usize) -> usize {
    while parents[i] != i {
        parents[i] = parents[parents[i]];
        i = parents[i];
    }
    i
}

/// `near` is the position that [`Pick::Nearest`] refers to, counted from the
/// corner of the picture. `random` is only used by [`Pick::Random`].
/// The memory it needs does not depend on how many spots there are.
pub fn find(picture: &Picture, shade: Shade, smallest: u32, pick: Pick, near: (i64, i64), mut random: impl FnMut() -> f64) -> Found {
    let mut rank = |b: &Blob| -> (u64, u64) {
        let beside = |at: i64, from: u32, to: u32| (i64::from(from) - at).max(at - i64::from(to)).max(0) as u64;
        match pick {
            Pick::Largest => (u64::MAX - b.pixels, 0),
            Pick::Nearest => {
                let (dx, dy) = (beside(near.0, b.left, b.right), beside(near.1, b.top, b.bottom));
                (dx * dx + dy * dy, u64::MAX - b.pixels)
            }
            Pick::Top => (b.top.into(), b.left.into()),
            Pick::Random => ((random() * (1u64 << 53) as f64) as u64, 0),
        }
    };
    let mut found = Found::default();
    let mut best: Vec<((u64, u64), Blob)> = Vec::new();
    let mut finish = |blob: &Blob| {
        if blob.pixels >= u64::from(smallest) {
            found.count += 1;
            best.push((rank(blob), *blob));
            if best.len() >= KEEP {
                best.sort_by_key(|(rank, _)| *rank);
                best.truncate(KEEP / 2);
            }
        }
    };

    // Goes down row by row. Only spots that reach the previous row can still grow.
    let mut row = vec![false; picture.width as usize];
    let (mut above, mut runs): (Vec<Run>, Vec<Run>) = Default::default();
    let mut blobs: Vec<Blob> = Vec::new();
    let mut parents: Vec<usize> = Vec::new();
    for y in 0..picture.height {
        mark(picture, y, shade, &mut row);
        parents.clear();
        parents.extend(0..blobs.len());
        runs.clear();
        let (mut x, mut first) = (0, 0);
        while let Some(skip) = row[x..].iter().position(|hit| *hit) {
            let start = x + skip;
            let end = row[start..].iter().position(|hit| !*hit).map_or(row.len(), |n| start + n);
            x = end;
            let (start, end) = (start as u32, end as u32);
            let mut blob = Blob { pixels: u64::from(end - start), left: start, right: end - 1, top: y, bottom: y, seed: (start, y) };
            let mut own: Option<usize> = None;
            while above.get(first).is_some_and(|r| r.end < start) {
                first += 1;
            }
            for r in above[first..].iter().take_while(|r| r.start <= end) {
                let other = root(&mut parents, r.blob);
                if own != Some(other) {
                    if let Some(own) = own {
                        blob.join(&blobs[own]);
                        parents[own] = other;
                    }
                    own = Some(other);
                }
            }
            let own = match own {
                Some(own) => {
                    blob.seed = blobs[own].seed;
                    blobs[own].join(&blob);
                    own
                }
                None => {
                    parents.push(blobs.len());
                    blobs.push(blob);
                    blobs.len() - 1
                }
            };
            runs.push(Run { start, end, blob: own });
        }
        // Number the spots of this row anew and finish the others.
        let mut numbers = vec![usize::MAX; blobs.len()];
        let mut next = Vec::with_capacity(runs.len());
        for run in &mut runs {
            let own = root(&mut parents, run.blob);
            if numbers[own] == usize::MAX {
                numbers[own] = next.len();
                next.push(blobs[own]);
            }
            run.blob = numbers[own];
        }
        for (i, blob) in blobs.iter().enumerate() {
            if parents[i] == i && numbers[i] == usize::MAX {
                finish(blob);
            }
        }
        blobs = next;
        std::mem::swap(&mut above, &mut runs);
    }
    blobs.iter().for_each(&mut finish);

    best.sort_by_key(|(rank, _)| *rank);
    best.truncate(MAX_SPOTS);
    let mut seen = Seen { picture, shade, bits: Vec::new() };
    found.spots = best.iter().map(|(_, blob)| seen.spot(blob)).collect();
    found
}

/// Walks through spots to find the pixel in their middle.
struct Seen<'a> {
    picture: &'a Picture,
    shade: Shade,
    /// Pixels that were visited.
    bits: Vec<u64>,
}

impl Seen<'_> {
    /// Whether a pixel has the color and was not visited yet.
    fn open(&self, x: u32, y: u32) -> bool {
        let i = y as usize * self.picture.width as usize + x as usize;
        let near = |c: usize| self.picture.rgba[i * 4 + c].abs_diff(self.shade.rgb[c]) <= self.shade.limit;
        self.bits[i / 64] >> (i % 64) & 1 == 0 && near(0) && near(1) && near(2)
    }

    /// Marks the whole run of pixels around an open one.
    fn take(&mut self, x: u32, y: u32) -> (u32, u32) {
        let (mut from, mut to) = (x, x);
        while from > 0 && self.open(from - 1, y) {
            from -= 1;
        }
        while to + 1 < self.picture.width && self.open(to + 1, y) {
            to += 1;
        }
        for x in from..=to {
            let i = y as usize * self.picture.width as usize + x as usize;
            self.bits[i / 64] |= 1 << (i % 64);
        }
        (from, to)
    }

    fn spot(&mut self, blob: &Blob) -> Spot {
        if self.bits.is_empty() {
            self.bits = vec![0; (self.picture.width as usize * self.picture.height as usize).div_ceil(64)];
        }
        let middle = (i64::from(blob.left + (blob.right - blob.left) / 2), i64::from(blob.top + (blob.bottom - blob.top) / 2));
        let mut best = (i64::MAX, blob.seed);
        let (from, to) = self.take(blob.seed.0, blob.seed.1);
        let mut todo = vec![(from, to, blob.seed.1)];
        while let Some((from, to, y)) = todo.pop() {
            let x = middle.0.clamp(from.into(), to.into());
            let distance = (x - middle.0).pow(2) + (i64::from(y) - middle.1).pow(2);
            best = best.min((distance, (x as u32, y)));
            for y in [y.checked_sub(1), Some(y + 1).filter(|y| *y < self.picture.height)].into_iter().flatten() {
                let mut x = from.saturating_sub(1);
                while x <= (to + 1).min(self.picture.width - 1) {
                    if self.open(x, y) {
                        let (from, to) = self.take(x, y);
                        todo.push((from, to, y));
                        x = to;
                    }
                    x += 1;
                }
            }
        }
        let (x, y) = best.1;
        Spot { x, y, pixels: blob.pixels, left: blob.left, top: blob.top, width: blob.right - blob.left + 1, height: blob.bottom - blob.top + 1 }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    const SHADE: Shade = Shade { rgb: [40, 200, 60], limit: 10 };

    /// `#` has the color, `+` is just within the limit and `-` just outside.
    fn draw(rows: &[&str]) -> Arc<Picture> {
        let color = |c| match c {
            '#' => [40, 200, 60, 255],
            '+' => [50, 190, 70, 255],
            '-' => [40, 211, 60, 255],
            _ => [0, 0, 0, 255],
        };
        Picture::new(rows[0].len() as u32, rows.len() as u32, rows.iter().flat_map(|r| r.chars().flat_map(color)).collect()).unwrap()
    }

    fn all(picture: &Picture, pick: Pick) -> Vec<(u32, u32, u64)> {
        let found = find(picture, SHADE, 1, pick, (0, 0), || 0.5);
        assert_eq!((found.count, measure(picture, SHADE)), (found.spots.len() as u64, found.spots.iter().map(|s| s.pixels).sum()));
        found.spots.iter().map(|s| (s.x, s.y, s.pixels)).collect()
    }

    #[test]
    fn finds_connected_spots() {
        assert_eq!(all(&draw(&["....", "...."]), Pick::Largest), []);
        assert_eq!(all(&draw(&["#"]), Pick::Largest), [(0, 0, 1)]);
        assert_eq!(all(&draw(&["#+-#"]), Pick::Largest), [(0, 0, 2), (3, 0, 1)]);
        // Corners connect, and arms that meet further down are one spot.
        assert_eq!(all(&draw(&["#....", ".#...", "..#.#"]), Pick::Largest), [(1, 1, 3), (4, 2, 1)]);
        assert_eq!(all(&draw(&["#.#.#", "#.#.#", "#####"]), Pick::Largest), [(2, 1, 11)]);
        assert_eq!(all(&draw(&["#####", "#...#", "#.#.#", "#...#", "#####"]), Pick::Largest), [(0, 2, 16), (2, 2, 1)]);
        // The edges of the picture are not connected.
        assert_eq!(all(&draw(&["#...", "...#", "#..."]), Pick::Top), [(0, 0, 1), (3, 1, 1), (0, 2, 1)]);
    }

    #[test]
    fn the_point_has_the_color() {
        // The middle of this ring is empty.
        let ring = draw(&["#####", "#...#", "#...#", "#...#", "#####"]);
        let s = find(&ring, SHADE, 1, Pick::Largest, (0, 0), || 0.0).spots[0];
        assert_eq!((s.left, s.top, s.width, s.height, s.pixels), (0, 0, 5, 5, 16));
        assert_eq!(measure(&draw(&["#"]), SHADE), 1);
        assert_eq!(ring.rgba[(s.y * 5 + s.x) as usize * 4], 40);
    }

    #[test]
    fn choices() {
        let picture = draw(&["#......", ".......", "..##..#", "..##..#"]);
        let pick = |pick, near| find(&picture, SHADE, 1, pick, near, || 0.0).spots.iter().map(|s| (s.left, s.top)).collect::<Vec<_>>();
        assert_eq!(pick(Pick::Largest, (0, 0)), [(2, 2), (6, 2), (0, 0)]);
        assert_eq!(pick(Pick::Top, (0, 0)), [(0, 0), (2, 2), (6, 2)]);
        // Also from outside the picture
        assert_eq!(pick(Pick::Nearest, (500, 3)), [(6, 2), (2, 2), (0, 0)]);
        assert_eq!(pick(Pick::Nearest, (-9, -9)), [(0, 0), (2, 2), (6, 2)]);
        let mut n = 0.9;
        let random = find(&picture, SHADE, 2, Pick::Random, (0, 0), || { n -= 0.4; n });
        assert_eq!((random.count, random.spots[0].pixels + random.spots[1].pixels), (2, 6));
        assert_eq!(find(&picture, SHADE, 5, Pick::Largest, (0, 0), || 0.0), Found::default());
    }

    /// Compares with a simple flood fill on noise.
    #[test]
    fn agrees_with_a_flood_fill() {
        let mut seed = 7u32;
        let mut next = || { seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223); seed >> 16 };
        for round in 0..300 {
            let (w, h) = (next() % 30 + 1, next() % 30 + 1);
            let hits: Vec<bool> = (0..w * h).map(|_| next() % 100 < 15 + round % 70).collect();
            let picture = Picture::new(w, h, hits.iter().flat_map(|hit| if *hit { [40, 200, 60, 255] } else { [0; 4] }).collect()).unwrap();
            let (mut left, mut want) = (hits.clone(), Vec::new());
            for start in 0..left.len() {
                let (mut todo, mut n) = (vec![start as i32], 0);
                while let Some(i) = todo.pop() {
                    if !std::mem::take(&mut left[i as usize]) {
                        continue;
                    }
                    n += 1;
                    let (x, y) = (i % w as i32, i / w as i32);
                    for (dx, dy) in [(-1, -1), (0, -1), (1, -1), (-1, 0), (1, 0), (-1, 1), (0, 1), (1, 1)] {
                        if (0..w as i32).contains(&(x + dx)) && (0..h as i32).contains(&(y + dy)) {
                            todo.push((y + dy) * w as i32 + x + dx);
                        }
                    }
                }
                if n > 0 {
                    want.push(n);
                }
            }
            want.sort_by(|a, b| b.cmp(a));
            let got = all(&picture, Pick::Largest);
            assert_eq!(got.iter().map(|s| s.2).collect::<Vec<_>>(), want);
            assert!(got.iter().all(|(x, y, _)| hits[(y * w + x) as usize]));
        }
    }

    #[test]
    fn many_spots_need_little_memory_and_time() {
        // Every second pixel of every second row, in the size of a 4K screen
        let (w, h) = (3840u32, 2160u32);
        let mut rgba = vec![0; (w * h * 4) as usize];
        for y in (0..h).step_by(2) {
            for x in (0..w).step_by(2) {
                rgba[((y * w + x) * 4) as usize..][..3].copy_from_slice(&[40, 200, 60]);
            }
        }
        let picture = Picture::new(w, h, rgba).unwrap();
        let start = std::time::Instant::now();
        let found = find(&picture, SHADE, 1, Pick::Top, (0, 0), || 0.0);
        println!("dots: {:?}", start.elapsed());
        assert_eq!((found.count, found.spots.len()), (u64::from(w / 2 * (h / 2)), MAX_SPOTS));
        let full = Picture::new(w, h, [40, 200, 60, 255].repeat((w * h) as usize)).unwrap();
        let start = std::time::Instant::now();
        let found = find(&full, SHADE, 1, Pick::Largest, (0, 0), || 0.0);
        println!("one color: {:?}", start.elapsed());
        assert_eq!((found.count, found.spots[0].x, found.spots[0].y), (1, 1919, 1079));
    }
}
