//! Support vector machine, calibration and repeatable random numbers.

use super::features::dot;

/// SplitMix64. The same start gives the same model.
pub struct Random(pub u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    pub fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }

    pub fn between(&mut self, low: f32, high: f32) -> f32 {
        low + (high - low) * (self.next() >> 40) as f32 / (1u32 << 24) as f32
    }

    pub fn shuffle<T>(&mut self, list: &mut [T]) {
        for i in (1..list.len()).rev() {
            list.swap(i, self.below(i + 1));
        }
    }
}

pub fn normalize(v: &mut [f32]) {
    let length = dot(v, v).sqrt();
    if length > 1e-6 {
        v.iter_mut().for_each(|x| *x /= length);
    }
}

/// Linear support vector machine, trained by dual coordinate descent (Hsieh et
/// al. 2008, the method of LIBLINEAR). Returns weights and offset, or `None` if cancelled.
pub fn separate(objects: &[Vec<f32>], others: &[Vec<f32>], random: &mut Random, go: &dyn Fn() -> bool) -> Option<(Vec<f32>, f32)> {
    let dimensions = objects[0].len();
    // Windows have different numbers of cells, but should count the same.
    let scale = 1.0 / ((dimensions / super::CHANNELS) as f32).sqrt();
    let cost = 1.0;
    let object_cost = cost * (others.len() as f32 / objects.len() as f32).clamp(1.0, 20.0);
    let rows: Vec<(&[f32], f32, f32)> = objects.iter().map(|x| (&x[..], 1.0, object_cost)).chain(others.iter().map(|x| (&x[..], -1.0, cost))).collect();
    let norms: Vec<f32> = rows.iter().map(|(x, ..)| dot(x, x) * scale * scale + 1.0).collect();
    let mut alphas = vec![0f32; rows.len()];
    let (mut weights, mut bias) = (vec![0f32; dimensions], 0f32);
    let mut order: Vec<usize> = (0..rows.len()).collect();
    for _ in 0..200 {
        if !go() {
            return None;
        }
        random.shuffle(&mut order);
        let mut largest = 0f32;
        for &i in &order {
            let (x, y, limit) = rows[i];
            let gradient = y * (dot(&weights, x) * scale + bias) - 1.0;
            let blocked = (alphas[i] <= 0.0 && gradient >= 0.0) || (alphas[i] >= limit && gradient <= 0.0);
            if blocked {
                continue;
            }
            largest = largest.max(gradient.abs());
            let before = alphas[i];
            alphas[i] = (before - gradient / norms[i]).clamp(0.0, limit);
            let step = (alphas[i] - before) * y;
            bias += step;
            weights.iter_mut().zip(x).for_each(|(w, x)| *w += step * scale * x);
        }
        if largest < 0.02 {
            break;
        }
    }
    weights.iter_mut().for_each(|w| *w *= scale);
    Some((weights, bias))
}

/// Confidence without any experience.
pub const PRIOR: [f32; 3] = [3.0, 4.0, -3.0];

/// Logistic regression on (rating, similarity), pulled towards [`PRIOR`]. The
/// fewer examples there are, the less it moves.
pub fn calibrate(objects: &[(f32, f32)], others: &[(f32, f32)]) -> [f32; 3] {
    let mut w = PRIOR;
    for _ in 0..3000 {
        let mut gradient = [0f32; 3];
        for (list, truth) in [(objects, 1.0), (others, 0.0)] {
            // Both sides count the same.
            let weight = objects.len().clamp(3, 30) as f32 / list.len().max(1) as f32;
            for (score, similarity) in list {
                let x = [*score, *similarity, 1.0];
                let p = 1.0 / (1.0 + (-(w[0] * x[0] + w[1] * x[1] + w[2])).exp());
                (0..3).for_each(|i| gradient[i] += weight * (p - truth) * x[i]);
            }
        }
        for i in 0..3 {
            w[i] -= 0.02 * (gradient[i] + 0.3 * (w[i] - PRIOR[i]));
        }
        // A higher rating never lowers the confidence.
        w[0] = w[0].max(0.5);
        w[1] = w[1].max(0.5);
    }
    w
}
