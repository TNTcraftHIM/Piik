/** Where the query stands in a text. Letters match in either case and in either Unicode form, as names and rooms do. */
export function textSearch(query: string) {
  const pattern = new RegExp(query.normalize("NFC").replace(/[\^$\\.*+?()[\]{}|/]/g, "\\$&"), "iu");
  return (text: string): { text: string; start: number; end: number } | null => {
    const searched = text.normalize("NFC"), found = pattern.exec(searched);
    return found && { text: searched, start: found.index, end: found.index + found[0].length };
  };
}
