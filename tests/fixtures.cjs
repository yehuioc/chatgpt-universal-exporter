'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const JSZip = require('jszip');
const { webcrypto } = require('node:crypto');
const source = fs.readFileSync(path.resolve(__dirname, '../ChatGPT_Universal_Exporter.user.js'), 'utf8');
function environment(fetch = () => { throw new Error('Network disabled'); }) {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://chatgpt.com/', runScripts: 'outside-only' });
    const w = dom.window;
    Object.defineProperty(w, 'crypto', {value: webcrypto});
    Object.assign(w, { JSZip, fetch, TextEncoder, TextDecoder, Blob, Response, Headers, CompressionStream,
        DecompressionStream, AbortController, AbortSignal, Request, Uint8Array, ArrayBuffer, DataView, confirm: () => true });
    const downloaded = [];
    w.URL.createObjectURL = blob => { downloaded.push(blob); return 'blob:test'; };
    w.URL.revokeObjectURL = () => {};
    w.HTMLAnchorElement.prototype.click = () => {};
    w.eval(source.replace(/\}\)\(\);\s*$/, `window.testApi = { listBackup, createTaskSession, enrich, hash, readEntry,
        analyseBody, branchStats, collectVisibleAttachments, runExport, showConversationPicker, sandboxLinks, suggestion,
        sourceIdentity, loadExportHistory, exportStatusOf, readDonor, showExportDialog, resumeDirectory, apiFetch,
        cancelActiveExport, openBackup, defaultFormats, get active(){ return activeExport; } };})();`));
    return { w, api: w.testApi, downloaded, $: selector => w.document.querySelector(selector), JSZip };
}
module.exports = { environment, JSDOM, JSZip };