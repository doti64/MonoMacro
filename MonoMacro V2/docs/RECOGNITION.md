# Recognition

Recognition models learn from your own images and find objects in screenshots:
icons, buttons, game sprites, symbols. Everything runs on the processor of your
computer. Nothing is downloaded or sent, and no graphics card is needed.

## Quick start

1. **Create recognition model** and give it a name.
2. **Add training image**, once per object. Use a cut out image of the object, or a
   screenshot and the position of the object in it.
3. Add a few images as **Only background**: screenshots in which the objects do not appear.
4. **Train recognition model**, then **Save recognition model**.
5. In the macro that needs it, **Open recognition model** once, then use
   **Recognize objects** as often as you like.

The folder [examples](../examples/README.md) has macros to import, among them a demo that
runs without preparation and one that learns from your screen. Their custom operations,
such as "Learn folder" and "Wait for object", can be used in your own macros.

## Results

"Recognize objects" stores a JSON list, best result first:

```json
[{ "label": "coin", "confidence": 0.973, "x": 412, "y": 96, "width": 32, "height": 32, "centerX": 428, "centerY": 112 }]
```

Read it with `json(found, "[0].centerX")` and `json_count(found)`. The number of
results and the label, confidence and center of the best one can also go to variables
directly. If nothing was found, these are empty or 0, so check the number first.

Positions count from the top left corner of the image, also when only a part of it is
searched. If the image is a captured region, enter the left and top of that region
under "Add to X" and "Add to Y". The results then fit the mouse steps.

The button "Select on screen" fills in a part of a captured image, see
[SCREEN_AND_DISCORD.md](SCREEN_AND_DISCORD.md#capturing).

A smaller search area is faster and gives fewer wrong results.

## Better models

- **Background images matter most.** Without them, the model has never seen what it
  should ignore. Use screenshots of the places in which it will search.
- Full screenshots with positions work better than cut out images, because the model
  sees the real surroundings. Label every object in them, or turn off "Everything else
  is background". The training warns about places that look like a forgotten label.
- Add the same image again with another position for each further object in it.
- If the model finds something wrong, add that screenshot as background or raise the
  lowest confidence. If it misses an object, add an example that looks like it.
- Use separate labels for things with different shapes, such as a wide and a round button.
- With images of at least three different places per label, the training leaves some out,
  checks itself with them and reports the share of objects found (`recall`) and of right
  results (`precision`) at a confidence of 80 %. With fewer it reports `null`.

## What it cannot do

- It recognizes things that **look nearly the same** every time. It does not
  understand categories: photos of any cat, people, or an object from all sides need a
  neural network.
- Objects can change in brightness, slightly in size and in their background. They are
  not found when they are **rotated, mirrored or largely covered**, unless such examples
  were added.
- Other sizes, from half to double, are only found with "From half to double", which
  takes several times longer. The size of a box is an estimate from the training images.
- It does not read text. Similar small grey symbols are mistaken for each other
  more easily than colourful or large objects.
- The confidence is a rating, not a guarantee. For steps that cannot be undone, check
  the result in another way as well.

| Limit | Value |
| --- | --- |
| Object | at least 8 × 8 pixels |
| Labels per model | 100 |
| Training images per model | 2000, together 512 MB compressed |
| Open models per run | 20 |

## Measurements

Screenshots of MonoMacro itself (1500 × 940 pixels) as a hard case: three grey icons of
22 × 22 pixels and one button, at a confidence of 80 %. The model had not been trained with
the screenshots it was tested on. They were used to choose the settings of the method,
though, so expect somewhat worse results with other programs. Training took up to about
2 seconds, and one search about 30–50 ms, with 8 threads.

| Training images | Found | Wrong results |
| --- | --- | --- |
| 1 cut out image per label, no background | 48 of 61 | 40 |
| 1 cut out image per label, 2 background images | 61 of 61 | 2 |
| 1 screenshot with 22 labelled objects | 61 of 61 | 3 |
| 3 such screenshots, 1 background image | 39 of 39 (4 of the 6 screenshots) | 1 |
| 1 screenshot, sizes from 75 to 150 %, "From half to double" | 88 of 89 | 0, but 180–680 ms per search |

One of the wrong results in most rows is the same trash can in another colour, on the card
of a "Delete file" step.

## Model files

A model lives in memory until it is closed or the run ends. Files need access to their
folder, as described in [FILES_AND_NETWORK.md](FILES_AND_NETWORK.md). "Save
recognition model" creates the file, and missing folders inside the allowed one. The
ending `.mmvision` is a suggestion.

- **With training images** a model can be trained further later. The file contains your
  screenshots, so do not share it if they show anything private.
- **Without** them the file is small and can only recognize.
- Every training raises the `revision` of the model; "Get model details" shows it. For
  older versions, save under a new name.
- Files name their format, recognition method and its version. MonoMacro refuses files
  from newer versions with a clear message, and damaged ones by their checksum. The
  layout is described in `crates/vision/src/file.rs`.

A failed or stopped training leaves the model as it was. Dry runs create and fill models
in memory, but do not train or save.

## How it works

The recognition is a separate library, `crates/vision`, that knows nothing about
macros. `crates/modules/src/vision.rs` connects it to the steps. MonoMacro has no
system for loading plugins from files, so it is built in.

An image is divided into cells of 4 × 4 pixels, described by the directions of their edges
and their colours. A linear support vector machine per label rates every position.
Training repeats several times with the places it got wrong. Finally, results are compared
with the training images, and both values give the confidence.

### Why not a neural network?

| Approach | Reason |
| --- | --- |
| YOLO and similar | Most accurate for varied objects. Training usually needs Python and many images, and models trained with the code of Ultralytics fall [under AGPL-3.0](https://ultralytics.com/licenses) by default |
| Training in Rust with [Burn](https://docs.rs/crate/burn) | We found no ready recipe for training an object detector with it |
| [ONNX Runtime](https://github.com/pykeio/ort) | Good for running finished networks, but does not cover training here. A candidate for a second engine |
| Comparing pixels | Simple, but fails with other backgrounds |
| **Edge and colour features with a linear classifier** | [Known to learn from a handful of images](https://blog.dlib.net/2014/02/dlib-186-released-make-your-own-object.html) within seconds without a graphics card; the features follow [Dollár et al.](https://www.cvlibs.net/projects/autonomous_vision_survey/literature/Dollar2014PAMI.pdf) |

A [study of interfaces](https://arxiv.org/abs/2008.05132) found that such older methods
generalize poorly over varied elements. That is the price, see "What it cannot do".

### Adding another engine

Implement `Engine` and `Detector` from `crates/vision/src/engine.rs` and add the engine to
`ENGINES`. Files name their engine, so existing models keep working. Steps, file
handling and training images stay the same.

`cargo run --release -p monomacro-vision --example evaluate -- plan.json` trains and
measures a model outside of the app; the format of the plan is described in
`crates/vision/examples/evaluate.rs`.
