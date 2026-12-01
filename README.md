# Agents Office

Agents Office is a local web app where you give a task to an **Office Manager** and follow the work in a 3D office. The manager picks specialists from six departments, gives each one an assignment, and brings their work back to you as one result. You can read it in the browser or open the saved Markdown file on your computer.

![The office view with six departments around the Brain and a task panel on the right](assets/readme-hero.jpg)

## Run it on your computer

You need **Git**, **Node.js 22.22.3 or newer** with npm, and an account with **Codex access**. The commands below work in Windows PowerShell, macOS Terminal, and Linux shells.

1. **Get the project.** Open a terminal and run these commands. If you already have the project, open a terminal in the folder containing `package.json` and start at step 2.

   ```sh
   git clone https://github.com/chidvielasparepalli/Agents.git
   cd Agents
   ```

2. **Install the dependencies and sign in to Codex.** Follow the sign-in instructions printed in the terminal. You can skip the login command if Codex is already signed in on this computer.

   ```sh
   npm ci
   npx codex login
   ```

3. **Start the office.** This command builds the interface and starts the local server.

   ```sh
   npm start
   ```

4. **Open the office in your browser.** Go to [http://127.0.0.1:4520](http://127.0.0.1:4520). The task panel shows **LIVE · CODEX** when it connects to the server. Keep the terminal open while you work.

Press **Ctrl+C** in that terminal to stop the office. Next time, open a terminal in the same project folder and run `npm start`.

## Try your first task

In **Office Manager**, paste this request and click **Add**. You can try it with an empty notes folder and no connected apps.

> Draft a welcome email for a neighborhood book club. Mention that we meet on the first Saturday of each month. Give me a subject line and a message under 100 words.

Expand the assignment beneath the task box to see who is working on it. When it finishes, click **View result** to read the draft. By default, the office also saves a Markdown copy under `brain/Agents Office/`.

## Work with your own notes and apps

- **Give the agents background.** The **Brain** is a folder of Markdown notes. Put a file such as `book-club.md` in `brain/` with your meeting place, reading list, or preferred tone. Then ask the manager to revise the welcome email using those notes. Relevant note content is sent to the model when it works on a task.
- **Connect an app when a task needs it.** Open **Profile → Settings → Applications**, choose an app, and follow its account setup. Gmail uses Composio and needs a Composio project key in the OS credential store or the server's `COMPOSIO_API_KEY` environment variable. Once Gmail is connected, try “List my Gmail labels.”
- **Schedule work.** Press **P** to open the calendar. Pick a date to schedule a task, or turn on **Repeat** for a recurring task. Keep the server running for work to start on schedule.

## Settings and troubleshooting

| If you want to… | What to do |
| --- | --- |
| Check whether Codex is signed in | Run `npx codex login status` from the project folder. If needed, run `npx codex login` and submit the task again. |
| Open the office when the browser cannot connect | Run `npm start`, leave the terminal open, and use the address printed there. |
| Choose a different port or notes folder | Create or edit `office.config.local.json` in the project folder. For example, `{ "port": 4521, "brain": "./my-notes" }`. Restart the server after saving. |
| Use Claude instead of Codex | Set `"backend": "claude"` in `office.config.local.json`, then restart. This backend uses a Claude Code sign-in or an `ANTHROPIC_API_KEY`. |
| Customize the agents' instructions | See the [guide to agent briefs and skills](SKILLS.md). |

## Credits and license

Agents Office was created by AJ Sahni of Sahni.ai. This version was modified by **chidvielasparepalli** to use Codex by default and extend application connections. The project is distributed under PolyForm Noncommercial 1.0.0 with Sahni.ai's additional terms. See the [original project](https://github.com/ajsahni/agents-office) and the [license and required notices](LICENSE).
