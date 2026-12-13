// Tiny DOM helpers. Text only (textContent / attributes); no HTML strings.
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function button(text: string, variant: "primary" | "secondary" = "primary", action?: string): HTMLButtonElement {
  const b = el("button", "button " + variant, text);
  b.type = "button";
  if (action) b.dataset.action = action;
  return b;
}

export function card(titleText: string, id: string): { section: HTMLElement; body: HTMLElement } {
  const section = el("section", "card");
  const title = el("h2", undefined, titleText);
  title.id = id;
  section.setAttribute("aria-labelledby", id);
  const body = el("div", "card-body");
  section.append(title, body);
  return { section, body };
}

export function statusLine(id?: string): HTMLParagraphElement {
  const p = el("p", "status");
  p.setAttribute("role", "status");
  p.setAttribute("aria-live", "polite");
  if (id) p.id = id;
  return p;
}

export function setTone(node: HTMLElement, tone: "ok" | "warn" | "error" | undefined): void {
  if (tone) node.dataset.tone = tone;
  else delete node.dataset.tone;
}

export function facts(rows: readonly (readonly [string, string, string?])[]): HTMLDListElement {
  const dl = el("dl", "facts");
  for (const [term, value, cls] of rows) dl.append(el("dt", undefined, term), el("dd", cls, value));
  return dl;
}

export function shortAddress(address: string): string {
  return address.length === 42 ? address.slice(0, 6) + "…" + address.slice(-4) : address;
}
