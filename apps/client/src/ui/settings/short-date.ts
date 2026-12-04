// The board's date form, apart from the account model so the enrollment modules (which tests load without any UI) can use it.

/** "11 月 25 日": the board's date form. */
export function shortDate(ms: number): string {
  const date = new Date(ms);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}
