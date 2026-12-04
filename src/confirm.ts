import { App, Modal } from "obsidian";
import type { ConfirmCopy } from "./menu";

/**
 * Confirmation for the two destructive row actions (D2/D2b): a modal
 * naming the file and the exact consequence, with CANCEL focused by
 * default — Enter destroys nothing. The copy comes in pre-built
 * (confirmCopy in menu.ts) from the FileChange captured when the menu
 * opened, so a live refresh under the dialog cannot retarget it.
 */
export class ConfirmModal extends Modal {
  constructor(
    app: App,
    private copy: ConfirmCopy,
    private onConfirm: () => void
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(this.copy.title);
    this.contentEl.createEl("p", { text: this.copy.body });
    const buttons = this.contentEl.createDiv({
      cls: "modal-button-container"
    });
    const cancel = buttons.createEl("button", { text: "Cancel" });
    cancel.addEventListener("click", () => this.close());
    const confirm = buttons.createEl("button", {
      cls: "mod-warning",
      text: this.copy.cta
    });
    confirm.addEventListener("click", () => {
      this.close();
      this.onConfirm();
    });
    cancel.focus();
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
