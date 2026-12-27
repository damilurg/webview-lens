// WebKit cannot be given a redirect as an answer (Playwright: "Cannot fulfill with redirect status"), so a
// page that goes there is answered instead.

/** The page that a redirect of a page is answered with. The part after # stays, as in a browser. */
export const redirectPage = (to: string): string => {
    const address = JSON.stringify(to).replaceAll('<', '\\u003c');

    return `<!doctype html><script>location.replace(${address}${to.includes('#') ? '' : ' + location.hash'})</script>`;
};
