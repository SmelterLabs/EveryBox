// A file name comes from the sender. Direction overrides and isolates can make
// "invoice<RLO>fdp.exe" read as "invoiceexe.pdf", and invisible characters can hide what is
// really there, so they are removed before the name is shown, copied or offered as a save name.
// Sender names are cleaned by the same stripper when a message is stored.
export { stripHiddenCharacters as displayFileName } from '../../../../packages/shared/src/classifier'
