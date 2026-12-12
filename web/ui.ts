export function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

export function field(label: string, input: HTMLInputElement | HTMLSelectElement) {
  const element = node("label", label);
  element.append(input);
  return element;
}

export function textInput(name: string, value = "", type = "text") {
  const input = node("input");
  input.type = type;
  input.name = name;
  input.value = value;
  return input;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
