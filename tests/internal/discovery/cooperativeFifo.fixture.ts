import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync } from 'node:child_process';
import { produceDiscoveryManifest } from '../../../src/internal/discovery/discoveryManifest.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-proof-fifo-'));
try {
  if (![0xef53, 0x58465342, 0x794c7630, 0x01021994].includes(fs.statfsSync(root).type)) {
    console.log('FIFO_PROOF_UNSUPPORTED_FS');
  } else {
    const file = path.join(root, 'a.ts');
    fs.writeFileSync(file, 'fictional raw bytes');
    const stats = fs.lstatSync(file);
    if (!stats.ino || !Number.isSafeInteger(stats.ino) || !Number.isSafeInteger(stats.dev) ||
        typeof fs.constants.O_NONBLOCK !== 'number' || typeof fs.constants.O_NOFOLLOW !== 'number') {
      console.log('FIFO_PROOF_UNSUPPORTED_FS');
      process.exitCode = 0;
    } else {
      const baseline = await produceDiscoveryManifest({ workspacePath: root, readMode: 'strict' });
      const open = fs.openSync;
      let replaced = false;
      fs.openSync = ((target: Parameters<typeof open>[0], flags: Parameters<typeof open>[1], mode?: Parameters<typeof open>[2]) => {
        if (String(target) === file && !replaced) {
          // Validate flags before creating a FIFO; even a regression must not hang.
          assert(typeof flags === 'number' && (flags & fs.constants.O_NONBLOCK) && (flags & fs.constants.O_NOFOLLOW));
          fs.unlinkSync(file);
          execFileSync('mkfifo', [file], { timeout: 1000 });
          replaced = true;
        }
        return open(target, flags, mode);
      }) as typeof open;
      syncBuiltinESMExports();
      try {
        await assert.rejects(produceDiscoveryManifest({ workspacePath: root, readMode: 'strict',
          strictVerification: { cooperativeLocalReads: true, hashConcurrency: 16,
            expectedRawHash: relative => baseline.files.find(entry => entry.path === relative)?.hash } }),
          /source identity changed/);
        assert(replaced);
        console.log('FIFO_PROOF_OK');
      } finally {
        fs.openSync = open;
        syncBuiltinESMExports();
      }
    }
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
