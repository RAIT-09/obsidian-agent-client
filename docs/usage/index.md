# Basic Usage

## Opening the Chat Panel

You can open the Agent Client chat panel in two ways:

- **Ribbon Icon**: Click the robot icon in the left ribbon

<p align="center">
  <img src="/images/ribbon-icon.webp" alt="Ribbon Icon" />
</p>

- **Command Palette**: Open the command palette (`Cmd/Ctrl + P`) and search for **"Open chat view"**

The chat panel opens in the right sidebar.

## Sending Messages

1. Type your message in the input field at the bottom
2. Press `Enter` or click the send button
3. Wait for the agent's response

<p align="center">
  <img src="/images/sending-messages.webp" alt="Sending Messages"  width="400" />
</p>

## Note Links in Messages

Note links in the agent's replies (`[[Note Name]]` wikilinks, or links to note paths inside your vault) and `@[[note]]` mentions in your own messages are clickable and open the note. Hold `Cmd/Ctrl` while hovering over one to preview the note, just like in the editor.

::: tip
Hover previews come from Obsidian's **Page preview** core plugin. To preview without holding `Cmd/Ctrl`, turn off **Agent Client** under **Settings → Page preview**. Agents are asked to write wikilinks by default; see [Prompt Injection](/usage/prompt-injection).
:::

## Sending Images and Files

You can attach images and files to your messages by pasting or dragging and dropping.

1. **Paste**: Copy a file or image and paste (`Cmd/Ctrl + V`) in the input field
2. **Drag and Drop**: Drag files onto the input area from Finder/Explorer or from Obsidian's file explorer (notes dragged from Obsidian become `@[[note]]` mentions)

Attached files appear as thumbnails or file icons below the text area. Click the **×** to remove.

<p align="center">
  <img src="/images/sending-images.webp" alt="Sending Images and Files" width="400" />
</p>

::: tip
Embedding images requires agent support. Non-image files are always sent as file path references.
:::

See [Sending Images and Files](/usage/sending-images) for more details.

## Viewing Images

Click an image attachment in your message, or an image in a tool call or permission request, to open it at full size. Thumbnails can also be focused with `Tab` and opened with `Enter` or `Space`. If a message or tool call contains several images, use the **←** / **→** keys or the arrow buttons to step through them. Press `Esc` or click outside the image to close the preview.

## Switching Agents

To switch agents for the current view:

1. Click the **⋮** (ellipsis) menu in the chat header
2. Under **"Switch agent"**, select the agent you want to use

This is a one-time change for that view only.

<p align="center">
  <img src="/images/switch-agent.webp" alt="Switch agent menu" width="400" />
</p>

::: tip
To change the default agent for new chat views, go to **Settings → Agent Client → Default agent**.

<img src="/images/switch-default-agent.webp" alt="Default agent setting" />
:::

## Multiple Chat Views

You can open multiple chat views to run independent conversations simultaneously. Each view has its own agent process and session.

See [Multi-Session Chat](/usage/multi-session) for details on:
- Opening multiple views
- Broadcast commands
- Focus navigation

## Floating Chat

A draggable, resizable chat window that floats over your workspace. Enable it in **Settings → Agent Client → Floating chat**.

See [Floating Chat](/usage/floating-chat) for details.

## Embedded Chat Blocks

Embed a live chat — or a quick-action button — directly inside a note using a fenced code block. The chat renders inline in Reading view, next to the content it is about.

````md
```agent-client
type: chat
```
````

See [Embeddable Agent Blocks](/usage/embeddable-blocks) for chat and button options, persistence, and examples.

## Changing Models and Modes

Below the input field, you'll find dropdowns to:

- **Change Model**: Switch between different AI models (e.g., Sonnet, Haiku for Claude)
- **Change Mode**: Switch agent modes (e.g., Plan Mode)

::: tip
Available models and modes depend on the active agent.
:::

## Starting a New Chat

Click the **New Chat** button in the header to start a fresh conversation. The previous chat can optionally be exported (see Settings).

## Stopping Generation

If the agent is generating a response and you want to stop it, click the **Stop** button that appears during generation.
