// A file name comes from the sender. Direction overrides and isolates can make
// "invoice<RLO>fdp.exe" read as "invoiceexe.pdf", and invisible characters can hide what is
// really there, so they are removed before the name is shown, copied or offered as a save name.
export function displayFileName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u3164\uffa0\ufe00-\ufe0f\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
}
