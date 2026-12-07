export function makeEl<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function makeButton(doc: Document, id: string, className: string, text?: string): HTMLButtonElement {
  const button = makeEl(doc, "button", className, text);
  button.id = id;
  button.type = "button";
  return button;
}
