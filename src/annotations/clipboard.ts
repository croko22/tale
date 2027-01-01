/** Copies text as one paragraph, also where the web view hides the clipboard API. */
export async function copyText(text: string): Promise<void> {
  const clean = text.replace(/\s+/g, " ").trim();
  try {
    await navigator.clipboard.writeText(clean);
  } catch {
    const field = document.createElement("textarea");
    field.value = clean;
    field.style.cssText = "position:fixed;opacity:0";
    document.body.append(field);
    field.select();
    document.execCommand("copy");
    field.remove();
  }
}
