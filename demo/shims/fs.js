// The browser build never reads files; model.js only needs this to import cleanly.
export default { existsSync: () => false, readFileSync: () => { throw new Error('No file system in the browser'); } };
