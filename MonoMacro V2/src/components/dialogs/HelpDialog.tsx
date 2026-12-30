import { Blocks, Bug, Camera, CircleHelp, FileJson, GitBranch, Globe, Layers, ListTree, Palette, MemoryStick, ScanSearch, Workflow } from 'lucide-react';
import { useAppStore } from '../../stores/appStore';
import { Modal } from '../common/Modal';

const SHORTCUTS: Array<[string, string]> = [
  ['F8', 'Stop the running macro or the active recording (works globally)'],
  ['F9', 'Run the macro open in the editor as a live run, or continue a paused run (works globally)'],
  ['F7', 'Pause or continue the run (works globally during editor runs)'],
  ['F10', 'Step: run one instruction. Without a run, start debugging as a dry run'],
  ['Shift + F10', 'Step over: run a step including everything nested in it'],
  ['B', 'Set or remove a breakpoint on the selected steps'],
  ['Ctrl + S', 'Save the current macro immediately'],
  ['Ctrl + Z', 'Undo the last edit'],
  ['Ctrl + Y / Ctrl + Shift + Z', 'Redo the last undone edit'],
  ['Ctrl + A', 'Select all steps'],
  ['Ctrl + C / Ctrl + X', 'Copy or cut the selected steps'],
  ['Ctrl + V', 'Paste steps after the selection, also into another macro'],
  ['Alt + ↑ / Alt + ↓', 'Move the selected step up or down'],
  ['Ctrl + PageUp / Ctrl + PageDown', 'Switch to the previous or next script'],
  ['Ctrl + D', 'Duplicate the selected steps'],
  ['Delete / Backspace', 'Delete the selected steps (asks for confirmation)'],
  ['Esc', 'Clear the selection or cancel a connection drag']
];

export function HelpDialog() {
  const openHelp = useAppStore((s) => s.openHelp);
  const close = (): void => openHelp(false);

  return (
    <Modal
      title="Help & shortcuts"
      subtitle="How MonoMacro thinks about macros, and the keys that make editing fast."
      icon={<CircleHelp size={16} />}
      width={660}
      onClose={close}
      footer={
        <button className="btn btn-primary" onClick={close}>
          Close
        </button>
      }
    >
      <div className="help">
        <div className="help-callout">
          <strong>One macro, two views.</strong> Simple mode and Advanced mode edit the exact same macro document and run on the same execution engine. Switch modes at any time — nothing is converted or lost.
        </div>

        <div className="help-columns">
          <section className="help-card">
            <div className="help-card-head">
              <ListTree size={15} />
              <span>Simple mode</span>
            </div>
            <p>
              A vertical timeline of step cards. Branches of <em>If</em> and <em>Loop</em> blocks are shown nested inside their parent card, so the reading order matches the execution order.
            </p>
            <ul>
              <li>Click a library action to append it (or to add it into the branch you selected).</li>
              <li>Drag actions from the library onto the timeline, between cards.</li>
              <li>Drag the grip handle of a card to reorder it or move it into a branch.</li>
              <li>Group cards to collapse them into a single labelled block.</li>
              <li>Recording appends real mouse and keyboard input as editable steps.</li>
            </ul>
          </section>
          <section className="help-card">
            <div className="help-card-head">
              <Workflow size={15} />
              <span>Advanced mode</span>
            </div>
            <p>
              An interactive node canvas. Every step is a node with an input on the left and output ports on the right (branches are separate ports). Connections define the same forest of chains the timeline shows.
            </p>
            <ul>
              <li>Drag a port to another node’s input to connect them. Drop on empty space to cancel.</li>
              <li>Hover a connection and click the × to disconnect it (the chain becomes unlinked).</li>
              <li>Drag nodes to arrange them; toggle snapping and the grid in the toolbar.</li>
              <li>Scroll to zoom, drag empty canvas to pan, use the minimap to jump around.</li>
              <li>Drag a library action onto the canvas to add a free node, then wire it up.</li>
              <li>Right-click a node for duplicate, enable, disconnect and delete actions.</li>
            </ul>
          </section>
        </div>

        <section className="help-card">
          <div className="help-card-head">
            <GitBranch size={15} />
            <span>How execution works</span>
          </div>
          <p>
            A macro is a forest of chains: the entry chain starts at the top step and follows <code>Next</code> ports, while <code>Then</code>, <code>Else</code> and <code>Body</code> ports hold nested branches that belong to their block. Each port connects to at most one step, so execution order is always unambiguous. Chains that are not connected to the entry step are shown as <strong>unlinked</strong> and never run. Whole-macro repeats are configured in the inspector when no step is selected.
          </p>
        </section>

        <section className="help-card">
          <div className="help-card-head">
            <Blocks size={15} />
            <span>Scripts, custom operations & variables</span>
          </div>
          <p>
            The macro panel on the left lists everything a macro contains. The <strong>main script</strong> runs when the macro starts. Other <strong>scripts</strong> run when a step calls them. Every script can hold any number of <strong>custom operations</strong>, which are reusable steps. Both appear in the action library, custom operations grouped by their script, and editing one changes every step that uses it.
          </p>
          <ul>
            <li>Give a script inputs and outputs in its settings. A call fills the inputs and can store the outputs in variables.</li>
            <li>Local variables start fresh on every call. Shared variables are visible everywhere and keep their value until the run ends.</li>
            <li>
              Click <code>f(x)</code> next to a setting to calculate it, e.g. <code>x + 10</code> or <code>"Round " + count</code>. Text goes in quotes.
            </li>
            <li>
              Texts can contain tags: <code>{'Started at ${Time}'}</code> becomes “Started at 3:46 PM”. Click <code>{'${ }'}</code> next to a text to insert one, or type <code>{'${'}</code> and pick a suggestion with the arrow keys and Enter. Variables and calculations work too, e.g. <code>{'${count + 1}'}</code>.
            </li>
            <li>Scripts cannot call themselves, directly or through others.</li>
          </ul>
        </section>

        <section className="help-card">
          <div className="help-card-head">
            <Layers size={15} />
            <span>Tasks: several things at the same time</span>
          </div>
          <p>
            Select a step that runs a script or custom operation and turn on <strong>Run as separate task</strong>. It then runs beside the rest of the macro, for example to watch your health while the main script farms. Up to 32 tasks can run at once.
          </p>
          <ul>
            <li>The steps under <strong>Tasks</strong> wait for, stop, pause and resume tasks. In conditions, use <code>task_running("Watch health")</code> and <code>tasks_running()</code>.</li>
            <li>Tasks take turns with mouse and keyboard: a click, drag, key press or text is never interrupted by another task. If several steps belong together, turn on <strong>Keep mouse and keyboard</strong> in the settings of their custom operation.</li>
            <li>Tasks exchange values through shared variables. <code>count + 1</code> counts correctly even if several tasks do it at once.</li>
            <li>For a task that repeats forever, set “When the main script ends” to “Stop it”, or the macro never ends.</li>
            <li>Stop and <strong>End macro</strong> end all tasks. The run log shows which task wrote a line and has a stop button for each task. A breakpoint pauses all of them.</li>
          </ul>
        </section>

        <section className="help-card">
          <div className="help-card-head">
            <Globe size={15} />
            <span>Files & network</span>
          </div>
          <p>
            Macros can only use the folders and sites you allow under <strong>Settings</strong>. This list belongs to your computer, not to a macro, so an imported macro cannot give itself access.
          </p>
          <ul>
            <li>Results go to variables. Read JSON with <code>json(answer, "items[0].name")</code>, count a list with <code>json_count(files)</code>.</li>
            <li>Set “If it fails” to “Continue” for macros that run for a long time, and check the stored error with an If step.</li>
            <li>Files are deleted to the recycle bin unless a step says otherwise. Replacing, moving and deleting needs full access to the folder.</li>
            <li>Dry runs read files, but they change nothing and connect to nothing.</li>
          </ul>
        </section>

        <section className="help-card">
          <div className="help-card-head">
            <Camera size={15} />
            <span>Images & Discord</span>
          </div>
          <p>
            <strong>Capture screen</strong> puts a picture into an image variable. Resize it, save it, hand it to a custom operation or send it with <strong>Send Discord message</strong>. The screen is only captured when such a step runs, and images are gone when the run ends.
          </p>
          <ul>
            <li>Add webhooks under <strong>Settings</strong>. Their addresses are encrypted on this computer. Macros only contain a reference, so exported macros do not reveal them.</li>
            <li>Discord limits how fast messages can be sent. MonoMacro waits as long as Discord asks for and then goes on.</li>
            <li>An If step can compare images: <code>before != after</code> is true if anything has changed.</li>
          </ul>
        </section>

        <section className="help-card">
          <div className="help-card-head">
            <Palette size={15} />
            <span>Colors</span>
          </div>
          <p>
            <strong>Find color</strong> gives you a point on the screen that has a color, so that a <strong>Click</strong> step can use it. <strong>Wait for color</strong> waits until one appears or disappears, and <strong>Measure color</strong> tells how full a health bar is.
          </p>
          <ul>
            <li>The pipette next to a color picks it from the screen, with a magnifier next to the mouse. Esc cancels.</li>
            <li>If the wrong things are found, search a smaller region, lower the tolerance or raise the smallest spot.</li>
            <li>To click the point, store X and Y in variables and use them in the Click step with <code>f(x)</code>. Check with an If step that something was found.</li>
            <li>Dry runs read the real screen, so you can test it without clicking.</li>
          </ul>
        </section>

        <section className="help-card">
          <div className="help-card-head">
            <ScanSearch size={15} />
            <span>Recognition</span>
          </div>
          <p>
            Teach a model to find icons, buttons or sprites: <strong>Create recognition model</strong>, <strong>Add training image</strong> for each example, <strong>Train</strong> and <strong>Save</strong>. Other macros open the file and use <strong>Recognize objects</strong> on a captured image. Everything stays on this computer.
          </p>
          <ul>
            <li>Also add screenshots without the objects as background. Without them the model makes many mistakes.</li>
            <li>It finds things that look nearly the same every time. It does not find rotated objects and does not understand categories such as “any cat”.</li>
            <li>For a captured region, enter its left and top under “Add to X” and “Add to Y”, so that the results fit the mouse steps.</li>
          </ul>
        </section>

        <section className="help-card">
          <div className="help-card-head">
            <MemoryStick size={15} />
            <span>Memory (optional)</span>
          </div>
          <p>
            Turn on memory access under <strong>Settings</strong> and approve an application. The library then has steps that read values from its memory. They can never change it.
          </p>
          <ul>
            <li><strong>Select process</strong> comes first. <strong>Read memory value</strong> then stores a value, and tells whether it is different from the last time.</li>
            <li><strong>Start memory monitor</strong> watches a value in the background, and <strong>Wait for memory change</strong> gives you one change after the other.</li>
            <li>Addresses like <code>game.exe+0x1A2B</code> still fit after a restart of the program, but often not after an update.</li>
            <li>Protected programs and those that run as administrator cannot be read. MonoMacro does not try to get around this.</li>
          </ul>
        </section>

        <section className="help-card">
          <div className="help-card-head">
            <Bug size={15} />
            <span>Debugging</span>
          </div>
          <p>
            Click the square on a step to set a breakpoint. Runs started from the editor pause <strong>before</strong> that step, and the debugger strip above the run log shows which step is next, the loop iteration and the cursor position. From there you can continue, step into branches or step over a whole block. In a live run, use the hotkeys instead of the buttons so the target window keeps the focus. Keys held by a “Hold key” step stay held while the run is paused. If the macro itself presses F7 or F10, that hotkey only works while the run is paused.
          </p>
        </section>

        <section className="help-card">
          <div className="help-card-head">
            <FileJson size={15} />
            <span>Files & autosave</span>
          </div>
          <p>
            Macros are stored as JSON in your local data folder and saved automatically a moment after every edit. A recovery draft is written while you type, so an unexpected close never loses work. Export creates a portable <code>.mmacro</code> file with the envelope <code>{'{ format: "monomacro", version, macro }'}</code>. Macros that use scripts, custom operations, variables or assets are written as version 2; all others stay readable by older versions of MonoMacro. Import accepts these files and automatically renames macros whose id already exists.
          </p>
        </section>

        <section className="help-card">
          <div className="help-card-head">
            <span className="kbd-icon">⌘</span>
            <span>Shortcuts</span>
          </div>
          <div className="shortcut-grid">
            {SHORTCUTS.map(([keys, desc]) => (
              <div key={keys} className="shortcut-row">
                <span className="kbd-group">
                  {keys.split(' / ').map((part, i) => (
                    <span key={part}>
                      {i > 0 && <span className="kbd-or">or</span>}
                      {part.split(' + ').map((k, j) => (
                        <span key={k}>
                          {j > 0 && <span className="kbd-plus">+</span>}
                          <kbd>{k}</kbd>
                        </span>
                      ))}
                    </span>
                  ))}
                </span>
                <span className="shortcut-desc">{desc}</span>
              </div>
            ))}
          </div>
        </section>
      </div>
    </Modal>
  );
}
