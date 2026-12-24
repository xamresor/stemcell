// The mark at the end of a question that wants words. Telegram sends the question along with the answer to it.
const MARK = /✎ (\S+)$/;

export const marked = (text: string, code: string): string => `${text}\n\n✎ ${code}`;
export const codeIn = (question: string | undefined): string | undefined => MARK.exec(question ?? "")?.[1];
