'use strict';
// Optional read-only archive inspection. Prints aggregate counts only, never names or dialogue content.
const { environment } = require('./fixtures.cjs');
const { openAsBlob } = require('node:fs');
(async () => {
    const { api, w } = environment();
    try {
        const file = await openAsBlob(process.argv[2]);
        const { entries, problems } = await api.listBackup(file, api.createTaskSession());
        const branches = api.branchStats(entries);
        const sum = fn => entries.reduce((n, item) => n + (fn(item) || 0), 0);
        console.log({ listed: entries.length, missingBody: sum(e => +!!e.missingBody), warnings: problems.length,
            missing: sum(e => e.missing), withMissing: sum(e => +(e.missing > 0)), saved: sum(e => e.saved?.size),
            localCandidates: sum(e => e.localCandidates), sharedTurns: sum(e => branches.get(e.id)?.sharedTurns),
            archived: sum(e => +!!e.is_archived), automation: sum(e => +!!e.metrics?.automation),
            withShared: sum(e => +(branches.get(e.id)?.sharedTurns > 0)) });
        let verified = 0;
        const digests = new Set();
        for (const e of entries) for (const key of e.keysToFind || []) {
            const local = await api.readDonor(e.donors, key, e.id);
            if (local) { verified++; digests.add(local.digest); }
        }
        console.log({ verified, uniqueRecovered: digests.size });
    } finally { w.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });