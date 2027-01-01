/** Interface text from i18n.js; looked up on each call so language switches affect the next render. */
const t = (key, params) => globalThis.grokRemoteI18n ? globalThis.grokRemoteI18n.t(key, params) : key;
const localize = (value, fallback = "") => globalThis.grokRemoteI18n
  ? globalThis.grokRemoteI18n.localize(value, fallback)
  : typeof value === "string" ? value : fallback;

export class SlashCommandMenu {
  constructor(options) {
    this._input = options.input;
    this._element = options.element;
    this._request = options.request;
    this._confirm = options.confirm ?? ((message) => globalThis.confirm?.(message) ?? true);
    this._context = options.context ?? null;
    this._onResult = options.onResult;
    this._onError = options.onError;
    this._onBusy = options.onBusy;
    this._onInputChanged = options.onInputChanged;
    this._commands = [];
    this._visibleItems = [];
    this._selectedIndex = 0;
    this._busy = false;
  }

  async load() {
    try {
      const data = await this._request("commands.list");
      this._commands = Array.isArray(data?.commands) ? data.commands : [];
      this.handleInput();
    } catch (error) {
      this._onError(error);
    }
  }

  close() {
    this._element.hidden = true;
    this._element.replaceChildren();
    this._visibleItems = [];
    this._selectedIndex = 0;
  }

  handleInput() {
    if (this._busy) return;
    const value = this._input.value;
    const match = /^\/([^\s/]*)$/.exec(value);
    if (!match || !this._commands.length) {
      this.close();
      return;
    }
    const query = match[1].toLowerCase();
    const commands = this._commands.filter((command) =>
      typeof command?.name === "string" && command.name.startsWith(query)
    );
    this._renderCommands(commands);
  }

  handleKeydown(event) {
    if (this._element.hidden || !this._visibleItems.length) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
      return true;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      this._moveSelection(event.key === "ArrowDown" ? 1 : -1);
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      this._visibleItems[this._selectedIndex]?.click();
      return true;
    }
    return false;
  }

  async submit(text) {
    if (!text.startsWith("/")) return false;
    const match = /^\/([a-z-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (!match) {
      this._onError(new Error(t("slash.unrecognized")));
      return true;
    }
    const command = this._commands.find((candidate) =>
      candidate.name === match[1] || (match[1] === "status" && candidate.name === "session-info")
    );
    if (!command) {
      this._onError(new Error(t("slash.unsupported", { name: match[1] })));
      return true;
    }
    const argument = match[2]?.trim() || null;
    if (command.action === "options" && !argument) {
      await this._openOptions(command);
      return true;
    }
    if (command.action === "argument" && !argument) {
      this._setInput(`/${command.name} `);
      this.close();
      return true;
    }
    if (command.action === "confirm" && !(await this._confirmBeforeExecute(command))) {
      return true;
    }
    await this._execute(
      command,
      command.action === "options" ? argument : null,
      command.action === "options" ? null : argument,
    );
    return true;
  }

  async runShortcut(name, option = null, returnFocusTo = null) {
    const command = this._commands.find((candidate) => candidate.name === name);
    if (!command) {
      this._onError(new Error(t("slash.shortcutUnavailable", { name })));
      return;
    }
    if (command.action === "confirm" && !(await this._confirmBeforeExecute(command, { returnFocusTo }))) return;
    await this._execute(command, option, null, false);
  }

  _renderCommands(commands) {
    const fragment = document.createDocumentFragment();
    const heading = document.createElement("div");
    heading.className = "slash-heading";
    heading.textContent = t("slash.heading");
    fragment.append(heading);
    const buttons = commands.map((command) => {
      const button = commandButton(`/${command.name}`, localize(command.description));
      button.addEventListener("click", () => void this._chooseCommand(command));
      fragment.append(button);
      return button;
    });
    if (!buttons.length) {
      const empty = document.createElement("p");
      empty.className = "slash-empty";
      empty.textContent = t("slash.noMatch");
      fragment.append(empty);
    }
    this._show(fragment, buttons);
  }

  async _chooseCommand(command) {
    if (command.action === "options") {
      await this._openOptions(command);
      return;
    }
    if (command.action === "argument") {
      this._setInput(`/${command.name} `);
      this.close();
      return;
    }
    if (command.action === "confirm" && !(await this._confirmBeforeExecute(command))) return;
    await this._execute(command, null, null);
  }

  async _confirmBeforeExecute(command, { returnFocusTo = null } = {}) {
    const before = this._context?.();
    if (before?.blocked) return false;
    this.close();
    const confirmed = await this._confirmCommand(command);
    if (!confirmed) {
      const target = returnFocusTo && !returnFocusTo.disabled ? returnFocusTo : this._input;
      if (target && !target.disabled) target.focus();
      return false;
    }
    const after = this._context?.();
    if (this._busy || after?.blocked ||
        (before && (after?.projectId !== before.projectId || after?.sessionId !== before.sessionId))) {
      return false;
    }
    return true;
  }

  async _confirmCommand(command) {
    const message = command.confirmation
      ? localize(command.confirmation)
      : t("slash.confirm", { name: command.name });
    const title = localize(command.title) || t("confirm.title");
    return Boolean(await this._confirm(message, { title }));
  }

  async _openOptions(command) {
    await this._withBusy(async () => {
      const data = await this._request("command.options", { command: command.name });
      this._renderOptions(command, data);
    }, false);
  }

  _renderOptions(command, data) {
    const items = Array.isArray(data?.items) ? data.items : [];
    this._renderOptionLevel(
      localize(data?.title, `/${command.name}`),
      items,
      () => {
        this._setInput("/");
        this.handleInput();
      },
      (item) => {
        if (Array.isArray(item.items) && item.items.length) {
          this._renderEffortOptions(command, item, data);
          return;
        }
        void this._execute(command, item.id, null);
      },
    );
  }

  _renderEffortOptions(command, model, parentData) {
    const modelLabel = localize(model.label, model.id).replace(/^✓\s*/, "");
    this._renderOptionLevel(
      t("slash.chooseEffort", { model: modelLabel }),
      model.items,
      () => this._renderOptions(command, parentData),
      (effort) => void this._execute(command, model.id, effort.id),
    );
  }

  _renderOptionLevel(titleText, items, onBack, onSelect) {
    const fragment = document.createDocumentFragment();
    const heading = document.createElement("div");
    heading.className = "slash-heading";
    const back = document.createElement("button");
    back.type = "button";
    back.className = "slash-back";
    back.textContent = `‹ ${t("common.back")}`;
    back.addEventListener("click", onBack);
    const title = document.createElement("strong");
    title.textContent = titleText;
    heading.append(back, title);
    fragment.append(heading);
    const buttons = items.map((item) => {
      const button = commandButton(localize(item.label, item.id), localize(item.description));
      button.addEventListener("click", () => onSelect(item));
      fragment.append(button);
      return button;
    });
    this._show(fragment, buttons);
  }

  async _execute(command, option, argument, clearInput = true) {
    await this._withBusy(async () => {
      this.close();
      if (clearInput) this._setInput("");
      const result = await this._request("command.run", {
        command: command.name,
        option,
        argument,
      });
      this._onResult(result);
    });
  }

  async _withBusy(action, disableComposer = true) {
    if (this._busy) return;
    this._busy = true;
    if (disableComposer) this._onBusy(true);
    try {
      await action();
    } catch (error) {
      this._onError(error);
    } finally {
      this._busy = false;
      if (disableComposer) this._onBusy(false);
    }
  }

  _show(fragment, buttons) {
    this._element.replaceChildren(fragment);
    this._element.hidden = false;
    this._visibleItems = buttons;
    this._selectedIndex = Math.max(0, buttons.findIndex((button) => !button.disabled));
    this._updateSelection();
  }

  _moveSelection(direction) {
    const total = this._visibleItems.length;
    for (let step = 1; step <= total; step += 1) {
      const index = (this._selectedIndex + direction * step + total * step) % total;
      if (!this._visibleItems[index]?.disabled) {
        this._selectedIndex = index;
        break;
      }
    }
    this._updateSelection();
  }

  _updateSelection() {
    this._visibleItems.forEach((button, index) => {
      button.setAttribute("aria-selected", index === this._selectedIndex ? "true" : "false");
    });
    this._visibleItems[this._selectedIndex]?.scrollIntoView({ block: "nearest" });
  }

  _setInput(value) {
    this._input.value = value;
    this._onInputChanged();
    this._input.focus();
  }
}

window.SlashCommandMenu = SlashCommandMenu;

function commandButton(label, description) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "slash-item";
  button.setAttribute("role", "option");
  const name = document.createElement("strong");
  name.textContent = label;
  const detail = document.createElement("span");
  detail.textContent = description;
  button.append(name, detail);
  return button;
}
