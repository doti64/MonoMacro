import { Blocks, Bug, CircleHelp, FileJson, GitBranch, ListTree, Workflow } from 'lucide-react';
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
            The macro panel on the left lists everything a macro contains. The <strong>main script</strong> runs when the macro starts. Other <strong>scripts</strong> and <strong>custom operations</strong> run when a step calls them; both appear in the action library, and editing one changes every step that uses it.
          </p>
          <ul>
            <li>Give a script inputs and outputs in its settings. A call fills the inputs and can store the outputs in variables.</li>
            <li>Local variables start fresh on every call. Shared variables are visible everywhere and keep their value until the run ends.</li>
            <li>
              Click <code>f(x)</code> next to a setting to calculate it, e.g. <code>x + 10</code> or <code>"Round " + count</code>. Text goes in quotes.
            </li>
            <li>Scripts cannot call themselves, directly or through others.</li>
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
