import { CancelledError, Prompter, type InStream } from "./prompts.js";
import type { IO } from "./shared.js";
import { rail, type Ui } from "./ui.js";
import { richView, type RichView } from "../setup/wizard-view.js";

export interface Terminal { input: InStream; ui: Ui }

export function terminal(io: IO): Terminal | undefined {
  const input = io.in ?? process.stdin;
  if (!io.noInput && io.ui?.tty && input.isTTY) return { input, ui: io.ui };
}

export async function guided({ input, ui }: Terminal, command: string,
  run: (prompt: Prompter, view: RichView) => Promise<number>): Promise<number> {
  const prompt = new Prompter(input, ui, true);
  const view = richView(ui);
  try {
    ui.write(rail(ui).intro(command, "").join("\n") + "\n");
    return await run(prompt, view);
  } catch (error) {
    if (!(error instanceof CancelledError)) throw error;
    view.outro("Stopped. Run " + command + " to continue.");
    return 130;
  } finally { prompt.close(); }
}
