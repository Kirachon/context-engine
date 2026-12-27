import type { IndexStatus } from '../serviceClient.js';

type IndexFreshnessWarningOptions = {
  prefix?: string;
  subject?: string;
};

export interface IndexFreshnessInfo {
  code: 'healthy' | 'indexing' | 'unindexed' | 'stale' | 'error';
  severity: 'ok' | 'warning' | 'error';
  summary: string;
  guidance: string[];
}

export interface StartupAutoIndexDecision {
  shouldAutoIndex: boolean;
  freshness: IndexFreshnessInfo;
}

export function evaluateIndexFreshness(status: IndexStatus): IndexFreshnessInfo {
  if (status.status === 'error') {
    return {
      code: 'error',
      severity: 'error',
      summary: 'Index is unhealthy due to an indexing error.',
      guidance: [
        'Run `reindex_workspace` to rebuild from scratch.',
        'Review `lastError` and server logs for the root cause before retrying.',
      ],
    };
  }

  if (status.status === 'indexing') {
    return {
      code: 'indexing',
      severity: 'warning',
      summary: 'Indexing is currently in progress; results may be incomplete.',
      guidance: ['Wait for indexing to complete, then re-check with `index_status`.'],
    };
  }

  if (!status.lastIndexed) {
    return {
      code: 'unindexed',
      severity: 'warning',
      summary: 'Index has not been built yet for this workspace.',
      guidance: ['Run `index_workspace` to build the initial index.'],
    };
  }

  if (status.freshnessCheckUnavailable === 'index_state_store_disabled') {
    return {
      code: 'stale',
      severity: 'warning',
      summary: 'The saved marker records an indexing run, not a verified current corpus.',
      guidance: [
        'Enable CE_INDEX_STATE_STORE=true and run index_workspace to verify file content and generation.',
      ],
    };
  }

  if (status.isStale && status.freshnessCheckIncomplete) {
    return {
      code: 'stale',
      severity: 'warning',
      summary: 'Could not verify whether the saved index is current. The check did not finish.',
      guidance: [
        'Check that the workspace and saved index files are readable, then run `index_status` again.',
        'Rebuild only if a complete check reports changes or the saved index is unusable.',
      ],
    };
  }

  if (status.isStale) {
    const causes = status.staleCauses?.filter((cause) => cause !== 'age' && cause !== 'unindexed') ?? [];
    const causeSuffix =
      causes.length > 0
        ? ` Causes: ${causes.join(', ')}.`
        : status.staleCauses?.includes('age')
          ? ' Causes: age.'
          : '';
    return {
      code: 'stale',
      severity: 'warning',
      summary: `Index appears stale and may not reflect recent file changes.${causeSuffix}`,
      guidance: ['Run `index_workspace` to refresh or `reindex_workspace` for a full rebuild.'],
    };
  }

  return {
    code: 'healthy',
    severity: 'ok',
    summary: 'Index is healthy and up to date.',
    guidance: [],
  };
}

export function evaluateStartupAutoIndex(status: IndexStatus): StartupAutoIndexDecision {
  const freshness = evaluateIndexFreshness(status);
  return {
    shouldAutoIndex: freshness.code === 'unindexed' ||
      (freshness.code === 'stale' &&
        (status.freshnessCheckUnavailable !== 'index_state_store_disabled' || !!status.staleCauses?.includes('age'))),
    freshness,
  };
}

export function getIndexFreshnessWarning(
  status: IndexStatus,
  options: IndexFreshnessWarningOptions = {}
): string | null {
  const { prefix = '', subject = 'Results' } = options;
  const reasons: string[] = [];
  const freshness = evaluateIndexFreshness(status);

  if (freshness.code === 'stale' && status.freshnessCheckUnavailable === 'index_state_store_disabled') {
    return `${prefix}Index freshness warning: marker-only mode cannot verify the current corpus. ${subject} may be incomplete. Enable CE_INDEX_STATE_STORE=true and run index_workspace.`;
  }

  if (freshness.code === 'stale' && status.freshnessCheckIncomplete) {
    return `${prefix}Index freshness warning: the check did not finish. ${subject} may be incomplete or outdated. Check file access and run index_status again.`;
  }

  if (freshness.code === 'error') {
    reasons.push(`index status is error${status.lastError ? ` (${status.lastError})` : ''}`);
  }
  if (freshness.code === 'unindexed') {
    reasons.push('workspace appears unindexed');
  }
  if (freshness.code === 'stale') {
    reasons.push('index is stale');
  }

  if (reasons.length === 0) {
    return null;
  }

  return `${prefix}Index freshness warning: ${reasons.join('; ')}. ${subject} may be incomplete or outdated until reindexing succeeds.`;
}
