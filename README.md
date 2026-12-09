# Local ACP for VS Code

Local ACP connects an Agent Client Protocol client, such as BB, to a local VS Code chat on Windows. The bridge uses a Windows named pipe and sends replies through the model configured in VS Code.

## Install and update on Windows

Install Node.js and PowerShell 7, then download [Update-LocalACP.ps1](https://raw.githubusercontent.com/aNNiPAk/vscode-local-acp/main/scripts/update-local-acp.ps1) and run it:

```powershell
pwsh -NoProfile -File .\Update-LocalACP.ps1 -InstallRoot 'D:\LocalACP'
```

Close VS Code Insiders before installing or updating Local ACP. For an Insiders system installation under Program Files, run PowerShell 7 as Administrator under the same Windows account.

Starting with v0.1.4, the updater patches the active Insiders installation in place. `-InstallRoot` selects where to store the bridge and launcher. Backups of the two modified bundles go under `resources/local-acp-backup` next to `resources/app` in the active Insiders build. Pass `-Source` for a nonstandard Insiders installation or `-Version` to select a compatible release.

Starting with v0.1.7, the updater also installs the Local ACP VSIX as a user extension. Open Insiders normally and follow the **Run** section. Run `D:\LocalACP\Update-LocalACP.ps1` after updating Insiders. Use `D:\LocalACP\Update-LocalACP.ps1 -Restore` to restore the stock bundles for the current Insiders commit.

## Supported source build

- VS Code 1.150.0, upstream commit `be5531a90f90f4b542c62017a78e08091a72a3e3`
- Windows x64, PowerShell 7, Node.js 24.22.3 or newer 24.x, pnpm 12.16.0
- Python and Visual Studio C++ tools with Windows SDK

From the Local ACP checkout, run `npm ci`, `npm run build` and `go -C packages/windows-pipe build -trimpath -o bin/WindowsPipe.exe .`. Use Go 1.25 or newer.

Clone Local ACP to a short path such as `D:\acp` and run `git submodule update --init --depth 1`. The `editor/` submodule points to the exact commit of the [VS Code fork](https://github.com/aNNiPAk/vscode-local-acp-core) used for the build. Run `scripts/build-editor-windows.ps1` from the Local ACP checkout. Add `-PrepareOnly` to verify the pinned source without building. For Visual Studio or an SDK installed outside the default locations, configure `vs2026_install` and make the SDK's x64 `signtool.exe` available on PATH. The upstream packager may also require its SDK lookup to point at the actual installation directory.

The script also accepts `-SourceRoot` for a separate checkout at the pinned fork commit or a supported upstream commit. For the latter, it applies the corresponding compatibility patch.

The alternative installer `scripts/prepare-insiders-1.150.ps1` prepares a separate copy of Insiders x64. It accepts commits `be5531a90f` and `8d578c3535` with their original bundled Copilot Chat.

## Run

Enable the built-in **GitHub Copilot Chat** extension in the profile and configure a Custom Endpoint model. Keep BB running when installing or updating Local ACP so the updater can register the agent or reuse its existing channel. The bridge reads the channel automatically. Enable Local ACP in VS Code user settings:

```json
{
  "localAcp.enabled": true
}
```

In a trusted local workspace with tool auto-approval disabled, run **Local ACP: Start Bridge** from the Command Palette. The BB model picker and the linked VS Code chat synchronize while the ACP session is open. Before each turn, the bridge validates the VS Code selection against the permitted local Custom Endpoint models. To use a fixed model, set `localAcp.followChatModel` to `false` and set `localAcp.modelId` and `localAcp.endpoint`. The VSIX comes with the Windows relay. For source development use `scripts/start-windows.ps1`.

The bridge extension defaults `chat.defaultToCopilotHarness` and `chat.editor.preferCopilotHarness` to `false` so VS Code can remember the Local harness for new chats. If the profile or workspace already sets either value to `true`, set it to `false` there and select **Local** once in the chat picker.

The BB catalog can copy a link to the original VS Code chat. Open it in a compatible editor with the Local ACP extension, the original profile and the original workspace. If Windows has no handler for the editor's URI scheme, use **Local ACP: Open Chat Link** in that editor and paste the link. Links contain the local chat ID and do not send a prompt or export the conversation.

## Windows artifacts

Public builds are available under [Releases](https://github.com/aNNiPAk/vscode-local-acp/releases). Each release includes the Windows x64 Local ACP bridge ZIP and its SHA-256 checksum.

The **Build Local ACP for Windows** workflow publishes `local-acp-windows-x64.zip` for changes to `main` and pull requests. In **Actions → Build Local ACP for Windows → Run workflow**, enable **build_editor** and leave **release_tag** empty to build the matching Code - OSS archive separately from the pinned fork. The bridge's `build-info.json` records both commits.

Unpack the bridge archive and use an existing compatible editor build. The bridge includes its Node dependencies and the Go Windows relay. The destination PC only needs Node.js. Stop the bridge and close its BB sessions before replacing the relay, then restart both sides. Use the existing x64 Node.js installation on the destination PC. Launch it with the bridge archive's `scripts/start-windows.ps1 -Editor '<path to Code - OSS.exe>'` plus the workspace, profile, model, endpoint and pipe arguments described above. Register the bridge from its intended permanent directory. For an existing BB registration, extract an update to a staging directory and copy the bridge files into the original bridge directory after stopping it, so BB's configured paths stay valid.

To package the bridge on your own PC, run `scripts/package-bridge-windows.ps1 -OutputDirectory D:\acp-artifacts` with Node.js, npm and Go 1.25 or newer.

To publish a release, tag a verified commit on `main` and push the tag. The workflow publishes the release after the bridge build and checksum check pass:

```powershell
git tag -a v0.1.0 -m 'Local ACP v0.1.0'
git push origin refs/tags/v0.1.0
```

If the tag push did not start a run, select `main` in **Run workflow** and enter the existing tag in **release_tag**. This builds that tag and publishes the same release. Use a new version tag for a new build.

## Maintenance

The 1.150 TypeScript patch accepts ACP `resource_link` blocks alongside a text prompt. Local links must resolve inside the current workspace. Use a file URI with `#L10` or `#L10-L20` for line references. This feature requires an editor built with the updated source patch.

A link that resolves to a folder inside the workspace becomes a native VS Code folder attachment. The bridge does not recurse through the folder. The client must be able to send the folder as an ACP resource link. A text ACP `resource` becomes a separate pasted-text attachment in VS Code. This requires the client to send embedded context. Limits are 32 attachments and 256 KiB of embedded text per prompt.

In BB, use **File attachments → Include text contents** to send a snapshot of a linked UTF-8 file as pasted text. Line ranges are applied before sending the attachment. Files must be inside an open workspace root and no larger than 256 KiB. **Link to file** remains the default. Folder attachments keep their normal behavior in both modes.

On that source build, the agent advertises `model` and `mode` session options. The available models come from VS Code's Custom Endpoint provider and must match the endpoint supplied when starting the bridge. The built-in modes are Agent, Ask and Edit. In Agent mode the chat uses the current VS Code tool selection, including MCP tools enabled there. ACP clients can change the options between turns. New chats start with the launch model, Agent mode and file links. Reopening a chat restores its selections from local VS Code workspace storage if they are still available. Storage retains the 512 most recently updated chats for the workspace.

For multiple working folders, save a local VS Code `.code-workspace` file and pass it as `-Workspace` when launching the editor. Put the primary folder first. In BB, use that folder as the session working directory and supply the remaining roots as ACP `additionalDirectories` in the same order. Local ACP verifies those roots against the workspace already open in VS Code. File and folder attachments can resolve inside any of those roots. Tool approvals remain in VS Code.

To pass BB dynamic tools into the editor, launch `start-windows.ps1` with `-EnableBbMcp` and open a BB session with dynamic tools. In the trusted VS Code workspace, review and approve the registration prompt, then enable the **Local ACP · BB tools** tool set in Agent mode if needed. VS Code registers the bridge in the current window and applies its normal server and tool approvals. Local ACP accepts one BB `bb-bridge` stdio server with a local executable and allows only the owning ACP session to submit turns while the provider is registered. The provider is disposed on ACP disconnect. Other MCP servers can still be configured through VS Code.

With the updated editor and a BB version that supports ACP forms, standard text-only tool confirmations and model questions appear in BB during the turn. Choose **Allow once** or **Deny** for a tool, or answer the form and submit it. Text questions and single-choice questions are supported. Terminal confirmations, custom approval controls, passwords, multi-select questions and forms with special validation are handled in VS Code. If a form cannot be displayed or a decision arrives after the original prompt has been resolved, the bridge leaves the editor in control.

When updating VS Code, create a new branch in the fork from the exact upstream commit and cherry-pick the Local ACP commits. Build Windows x64, then verify in BB that a reply reaches the original VS Code chat and that a question or tool confirmation can be answered. Update the submodule pointer after that check. The standalone TypeScript patch is an export for users who build from a separate upstream checkout.

To move the changes by hand, check out the updated upstream commit in the fork and cherry-pick the Local ACP commits from oldest to newest. For 1.150, the series is `3691d609`, `ff33d960`, `c3ed7c9c`. Once the new fork branch is published, check out its commit in `editor/`, stage `editor` and run the Windows workflow on that candidate branch. The bridge archive requires a compatible editor containing those changes. Stock Insiders updates do not carry the edits forward automatically.
