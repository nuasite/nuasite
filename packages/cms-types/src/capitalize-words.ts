/**
 * Make the first letter of each word upper case, for a label derived from a name in the code.
 *
 * Not `/\b\w/g`: those know ASCII only, so in `růžová` they see a new word after every accented letter
 * (`RůžOvá`) and leave an accented first letter as it is.
 */
export function capitalizeWords(text: string): string {
	return text.replace(/[\p{L}\p{N}_][\p{L}\p{M}\p{N}_'’]*/gu, word => word.charAt(0).toUpperCase() + word.slice(1))
}
