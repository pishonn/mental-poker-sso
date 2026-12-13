// Minimal DOM builder. Text goes through textContent only; no HTML strings.
type Child = Node | string | number | false | null | undefined;
type Attrs = Record<string, string | number | boolean | undefined | null | ((e: Event) => void)>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Attrs | null, ...children: (Child | Child[])[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (typeof v === "function") node.addEventListener(k.replace(/^on/, "").toLowerCase(), v as EventListener);
      else if (k === "class") node.className = String(v);
      else if (k === "text") node.textContent = String(v);
      else if (v === true) node.setAttribute(k, "");
      else node.setAttribute(k, String(v));
    }
  }
  append(node, children);
  return node;
}

export function append(node: Node, children: (Child | Child[])[]): void {
  for (const c of children.flat()) {
    if (c === undefined || c === null || c === false) continue;
    node.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
}

/** Replace a region's content. */
export function fill(node: Element, ...children: (Child | Child[])[]): void {
  node.replaceChildren();
  append(node, children);
}

/** Preserve disclosure state and keyboard focus when a screen polls for updates. */
export function replaceScreen(root: HTMLElement, next: HTMLElement): void {
  const disclosures = (node: HTMLElement) => [...node.querySelectorAll<HTMLDetailsElement>("details[data-disclosure]")];
  const open = new Set(disclosures(root).filter((element) => element.open).map((element) => element.dataset.disclosure));
  for (const element of disclosures(next)) element.open = open.has(element.dataset.disclosure);

  const focusKey = (element: HTMLElement): string | undefined => {
    if (element.id) return "id:" + element.id;
    if (element.dataset.action) return "action:" + element.dataset.action;
    if (element.tagName === "SUMMARY") return "details:" + element.parentElement?.dataset.disclosure;
    return undefined;
  };
  const active = document.activeElement;
  const key = active instanceof HTMLElement && root.contains(active) ? focusKey(active) : undefined;
  root.replaceChildren(next);
  if (key) {
    const replacement = [...root.querySelectorAll<HTMLElement>("[id], [data-action], details[data-disclosure] > summary")]
      .find((element) => focusKey(element) === key);
    replacement?.focus({ preventScroll: true });
  }
}

export function button(label: string, opts: { variant?: "primary" | "secondary" | "quiet" | "danger"; action?: string; disabled?: boolean; onClick?: () => void; title?: string } = {}): HTMLButtonElement {
  const b = h("button", { type: "button", class: `btn btn-${opts.variant ?? "secondary"}`, "data-action": opts.action, title: opts.title }, label);
  b.disabled = opts.disabled === true;
  if (opts.onClick) b.addEventListener("click", opts.onClick);
  return b;
}

export function spinner(label?: string): HTMLSpanElement {
  return h("span", { class: "spinner", role: label ? "img" : undefined, "aria-label": label, "aria-hidden": label ? undefined : "true" });
}
