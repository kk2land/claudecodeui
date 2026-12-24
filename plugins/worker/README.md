# Worker Plugin

The bundled Worker plugin runs delegated tasks through local worker engines and records their
configuration, runs, logs, worktrees, and notifications. GeminiDock is an optional macOS engine.

## GeminiDock activation

GeminiDock requires macOS, Gemini.app, and a working `geminidock` CLI. It is disabled by default
and is controlled at CloudCLI startup:

- `CLOUDCLI_ENABLE_GEMINIDOCK_WORKER=true` enables the engine. Only the exact lowercase value
  `true` enables it; any other value or an absent variable keeps it off.
- `CLOUDCLI_GEMINIDOCK_PATH=/absolute/path/to/geminidock` selects an explicit executable. The
  value must be an absolute path to an executable file. When this variable is absent or blank,
  the service resolves `geminidock` from `PATH`.

If the explicit path is invalid, or no executable can be resolved from `PATH`, only GeminiDock
stays disabled (`geminidockEnabled: false`) and GeminiDock operations report an explicit error.
Other engines remain available, and GeminiDock never falls back to another engine.

After setting or changing these variables, restart the CloudCLI service. In **Worker settings**,
add a **GeminiDock** config and optionally set its name, default model, task roles, default-config
selection, enabled state, concurrency, and hard timeout. The model is a free-form CLI model name;
leaving it blank uses the model currently selected in Gemini.app. GeminiDock does not expose
reasoning effort, provider, or API-key controls.

Only one GeminiDock config may exist per settings document (enabled or disabled); add, copy, and
engine switch are blocked until it is deleted. GeminiDock `concurrency` is an editable positive
integer that defaults to **1** when added or switched. Each instance judges the total occupancy
of the same macOS user across all projects and CloudCLI instances against its own configured
limit, so set the same value on every instance. Lowering the limit does not interrupt running
tasks. Cross-engine role routing skips a busy GeminiDock limit, while explicit type/config
selections and resumes stay queued; the OS file locks are independent of `HOME` and queue waiting
does not consume execution timeout.

Each run invokes the native runner with `--dir <cwd> --brief <prompt.md path> --allow-folder-menu
[--model <model>] --timeout <minutes>`. The valueless `--allow-folder-menu` flag is passed exactly
once on both new runs and resumes. When a config has no hard timeout (`null`), the CLI receives a 10-year
timeout instead of waiting forever. The result is read from
`.gemini-task/<task_id>/result.md`, `conv_id` supports resume, and cancellation, timeout, logs,
and plugin worktrees follow the normal Worker lifecycle.

When GeminiDock is off, its configs are hidden from the Worker settings projection and new
dispatch or resume is rejected. Stored configs, the saved default, and existing run history are
preserved and become visible again when the engine is re-enabled.
