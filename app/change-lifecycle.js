'use strict';

// Explicit Change, Approval & Self-Improvement Lifecycle state machine.
// Single source of truth shared across changes, engineering runs, Improve, unified runs, status, and API introspection.
// Pure: zero I/O, zero timers.

const CHANGE_STATES = Object.freeze({
  planned: Object.freeze({
    live: true,
    terminal: false,
    stageable: true,
    stage: 'planning',
    executionStatus: 'queued',
    engineeringStatus: null,
    improveBadge: Object.freeze(['Planning', 'neutral']),
    label: 'Planned',
    description: 'Patch plan prepared; ready to stage and validate.'
  }),
  needs_context: Object.freeze({
    live: false,
    terminal: true,
    stageable: false,
    stage: 'attention',
    executionStatus: 'failed',
    engineeringStatus: null,
    improveBadge: Object.freeze(['Needs context', 'attention']),
    label: 'Needs context',
    description: 'Planner produced no file edits; add context and replan.'
  }),
  patch_failed: Object.freeze({
    live: true,
    terminal: false,
    stageable: true,
    stage: 'attention',
    executionStatus: 'failed',
    engineeringStatus: null,
    improveBadge: Object.freeze(['Needs a look', 'bad']),
    label: 'Needs a look',
    description: 'Patch operations did not apply cleanly; inspect and restage.'
  }),
  validation_failed: Object.freeze({
    live: true,
    terminal: false,
    stageable: true,
    stage: 'attention',
    executionStatus: 'failed',
    engineeringStatus: null,
    improveBadge: Object.freeze(['Needs a look', 'bad']),
    label: 'Needs a look',
    description: 'Staged build failed validation checks; fix and restage.'
  }),
  staged: Object.freeze({
    // Legacy state kept for older persisted changes and unit tests.
    live: true,
    terminal: false,
    stageable: false,
    stage: 'review',
    executionStatus: 'running',
    engineeringStatus: null,
    improveBadge: Object.freeze(['Testing', 'neutral']),
    label: 'Testing',
    description: 'Legacy staged change awaiting completion.'
  }),
  awaiting_approval: Object.freeze({
    live: true,
    terminal: false,
    stageable: false,
    stage: 'review',
    executionStatus: 'awaiting_approval',
    engineeringStatus: 'awaiting_approval',
    improveBadge: Object.freeze(['Waiting for your OK', 'attention']),
    label: 'Ready to review',
    description: 'Staged build passed validation and awaits owner decision.'
  }),
  approved: Object.freeze({
    live: true,
    terminal: false,
    stageable: false,
    stage: 'ready',
    executionStatus: 'running',
    engineeringStatus: 'approved',
    improveBadge: Object.freeze(['Shipping', 'accent']),
    label: 'Approved',
    description: 'Approved; ready to apply to workspace or hand to Claude as a PR.'
  }),
  apply_requested: Object.freeze({
    live: true,
    terminal: false,
    stageable: false,
    stage: 'shipping',
    executionStatus: 'running',
    engineeringStatus: 'apply_requested',
    improveBadge: Object.freeze(['Shipping', 'accent']),
    label: 'Deployment queued',
    description: 'Queued for host deployment.'
  }),
  rejected: Object.freeze({
    live: false,
    terminal: true,
    stageable: false,
    stage: 'closed',
    executionStatus: 'failed',
    engineeringStatus: 'needs_attention',
    improveBadge: Object.freeze(['Rejected', 'neutral']),
    label: 'Rejected',
    description: 'Rejected or retired before shipping.'
  }),
  applied: Object.freeze({
    live: false,
    terminal: true,
    stageable: false,
    stage: 'done',
    executionStatus: 'completed',
    engineeringStatus: 'applied',
    improveBadge: Object.freeze(['Done', 'good']),
    label: 'Done',
    description: 'Applied to workspace or deployed to Local AI.'
  }),
  deploy_failed: Object.freeze({
    live: false,
    terminal: true,
    stageable: false,
    stage: 'attention',
    executionStatus: 'failed',
    engineeringStatus: 'needs_attention',
    improveBadge: Object.freeze(['Needs a look', 'bad']),
    label: 'Deploy failed',
    description: 'Deployment failed before healthy startup.'
  }),
  rolled_back: Object.freeze({
    live: false,
    terminal: true,
    stageable: false,
    stage: 'attention',
    executionStatus: 'failed',
    engineeringStatus: 'needs_attention',
    improveBadge: Object.freeze(['Needs a look', 'bad']),
    label: 'Rolled back',
    description: 'Deployment rolled back to the previous release.'
  })
});

const LIVE_CHANGE_STATES = Object.freeze(Object.keys(CHANGE_STATES).filter(s => CHANGE_STATES[s].live));
const STAGEABLE_STATES = Object.freeze(Object.keys(CHANGE_STATES).filter(s => CHANGE_STATES[s].stageable));
const FAILED_STAGE_STATES = Object.freeze(['patch_failed', 'validation_failed']);
const LOCKED_CHANGE_STATES = Object.freeze(['approved', 'apply_requested']);
const DEPLOY_RESULT_STATES = Object.freeze(['applied', 'rolled_back', 'deploy_failed']);

const DEPLOY_FROM_STATES = Object.freeze({
  applied: Object.freeze(['approved', 'apply_requested', 'deploy_failed', 'applied']),
  deploy_failed: Object.freeze(['approved', 'apply_requested', 'deploy_failed']),
  rolled_back: Object.freeze(['approved', 'apply_requested', 'deploy_failed', 'applied', 'rolled_back'])
});

const TRANSITION_SPEC = Object.freeze({
  stage: Object.freeze({
    from: STAGEABLE_STATES,
    to: Object.freeze(['awaiting_approval', 'validation_failed', 'patch_failed']),
    method: 'POST',
    path: '/api/changes/stage'
  }),
  approve: Object.freeze({
    from: Object.freeze(['awaiting_approval']),
    to: Object.freeze(['approved']),
    method: 'POST',
    path: '/api/changes/approve'
  }),
  reject: Object.freeze({
    from: Object.freeze(['awaiting_approval']),
    to: Object.freeze(['rejected']),
    method: 'POST',
    path: '/api/changes/approve'
  }),
  request_apply: Object.freeze({
    from: Object.freeze(['approved']),
    to: Object.freeze(['applied', 'approved']),
    method: 'POST',
    path: '/api/changes/request-apply'
  }),
  report_deploy_result: Object.freeze({
    from: Object.freeze(['approved', 'apply_requested', 'deploy_failed', 'applied', 'rolled_back']),
    to: DEPLOY_RESULT_STATES,
    method: 'POST',
    path: '/api/changes/deploy-result'
  })
});

function stateMeta(status) {
  const key = String(status || '').trim();
  return Object.hasOwn(CHANGE_STATES, key) ? CHANGE_STATES[key] : null;
}

function isLiveChange(changeOrStatus) {
  const status = typeof changeOrStatus === 'string' ? changeOrStatus : changeOrStatus?.status;
  return Boolean(stateMeta(status)?.live);
}

function isFailedStage(changeOrStatus) {
  const status = typeof changeOrStatus === 'string' ? changeOrStatus : changeOrStatus?.status;
  return FAILED_STAGE_STATES.includes(status);
}

function engineeringRunStatus(changeStatus) {
  return stateMeta(changeStatus)?.engineeringStatus || null;
}

function normalizedExecutionStatus(value) {
  const s = String(value || '').toLowerCase().trim();
  if (['complete', 'completed', 'applied', 'success', 'succeeded'].includes(s)) return 'completed';
  if (['cancelled', 'canceled'].includes(s)) return 'cancelled';
  if (s === 'awaiting_approval') return 'awaiting_approval';
  if (['running', 'approved', 'apply_requested', 'staged'].includes(s)) return 'running';
  if (Object.hasOwn(CHANGE_STATES, s)) return CHANGE_STATES[s].executionStatus;
  if (['error', 'failed', 'needs_attention'].includes(s)) return 'failed';
  return 'queued';
}

function lifecycleStage(change) {
  const meta = stateMeta(change?.status);
  if (!meta) return 'unknown';
  if (change?.status === 'approved' && change?.target === 'self' && change?.shipVia === 'pr') return 'shipping';
  return meta.stage;
}

function allowedActionsFor(change) {
  if (!change || !change.id) return [];
  const status = String(change.status || '');
  const id = change.id;
  const out = [];
  if (STAGEABLE_STATES.includes(status)) {
    out.push({
      action: 'stage',
      label: status === 'planned' ? 'Stage & validate' : 'Retry staging',
      method: 'POST',
      path: '/api/changes/stage',
      bodyHint: { id },
      nextStatuses: ['awaiting_approval', 'validation_failed', 'patch_failed']
    });
  }
  if (status === 'awaiting_approval') {
    out.push(
      {
        action: 'approve',
        label: 'Approve',
        method: 'POST',
        path: '/api/changes/approve',
        bodyHint: { id, decision: 'approved' },
        nextStatuses: ['approved']
      },
      {
        action: 'reject',
        label: 'Reject',
        method: 'POST',
        path: '/api/changes/approve',
        bodyHint: { id, decision: 'rejected' },
        nextStatuses: ['rejected']
      }
    );
  }
  if (status === 'approved' && !(change.target === 'self' && change.shipVia === 'pr')) {
    out.push({
      action: 'request_apply',
      label: change.target === 'self' ? 'Ship as a pull request' : 'Apply to workspace',
      method: 'POST',
      path: '/api/changes/request-apply',
      bodyHint: { id },
      nextStatuses: [change.target === 'self' ? 'approved' : 'applied']
    });
  }
  if (change.target === 'self' && ['approved', 'apply_requested', 'deploy_failed'].includes(status)) {
    out.push({
      action: 'report_deploy_result',
      label: 'Report deployment result',
      method: 'POST',
      path: '/api/changes/deploy-result',
      bodyHint: { id, status: 'applied | deploy_failed | rolled_back', detail: '' },
      nextStatuses: ['applied', 'deploy_failed', 'rolled_back']
    });
  } else if (status === 'applied') {
    out.push({
      action: 'report_deploy_result',
      label: 'Report rollback',
      method: 'POST',
      path: '/api/changes/deploy-result',
      bodyHint: { id, status: 'rolled_back', detail: '' },
      nextStatuses: ['rolled_back']
    });
  } else if (change.target !== 'self' && ['apply_requested', 'deploy_failed'].includes(status)) {
    out.push({
      action: 'report_deploy_result',
      label: 'Report deployment result',
      method: 'POST',
      path: '/api/changes/deploy-result',
      bodyHint: { id, status: 'applied | deploy_failed | rolled_back', detail: '' },
      nextStatuses: ['applied', 'deploy_failed', 'rolled_back']
    });
  }
  return out;
}

function validateTransition(change, action, targetStatus = null) {
  const currentStatus = String(change?.status || '');
  const allowedActions = allowedActionsFor(change);
  let allowedFrom = null;
  let error = '';

  if (action === 'stage') {
    allowedFrom = TRANSITION_SPEC.stage.from;
    if (!allowedFrom.includes(currentStatus)) {
      error = `Change cannot be staged from status ${currentStatus}`;
    }
  } else if (action === 'approve' || action === 'reject') {
    allowedFrom = TRANSITION_SPEC[action].from;
    if (!allowedFrom.includes(currentStatus)) {
      error = `Change is not awaiting approval (${currentStatus})`;
    }
  } else if (action === 'request_apply') {
    allowedFrom = TRANSITION_SPEC.request_apply.from;
    if (!allowedFrom.includes(currentStatus)) {
      error = `Change must be approved before apply (${currentStatus})`;
    }
  } else if (action === 'report_deploy_result') {
    const next = String(targetStatus || '');
    allowedFrom = DEPLOY_FROM_STATES[next] || null;
    if (!allowedFrom) {
      error = `Invalid deployment status: ${next}`;
    } else if (!allowedFrom.includes(currentStatus)) {
      error = `Change must be approved before reporting ${next} (${currentStatus})`;
    }
  } else {
    error = `Unknown change lifecycle action: ${action}`;
  }

  if (!error) return { ok: true };
  return {
    ok: false,
    statusCode: 409,
    code: 'INVALID_TRANSITION',
    error,
    action,
    targetStatus,
    currentStatus,
    allowedFromStatuses: allowedFrom || [],
    allowedActions
  };
}

function describeChange(change) {
  const meta = stateMeta(change?.status);
  return {
    lifecycleStage: lifecycleStage(change),
    stateLabel: meta?.label || String(change?.status || 'Unknown'),
    allowedActions: allowedActionsFor(change)
  };
}

function capabilitiesSchema() {
  return {
    initialState: 'planned',
    liveStates: LIVE_CHANGE_STATES,
    stageableStates: STAGEABLE_STATES,
    terminalStates: Object.keys(CHANGE_STATES).filter(s => CHANGE_STATES[s].terminal),
    states: Object.fromEntries(Object.entries(CHANGE_STATES).map(([k, v]) => [k, {
      live: v.live,
      terminal: v.terminal,
      stage: v.stage,
      label: v.label,
      description: v.description
    }])),
    transitions: TRANSITION_SPEC
  };
}

module.exports = {
  CHANGE_STATES,
  LIVE_CHANGE_STATES,
  STAGEABLE_STATES,
  FAILED_STAGE_STATES,
  LOCKED_CHANGE_STATES,
  DEPLOY_RESULT_STATES,
  DEPLOY_FROM_STATES,
  TRANSITION_SPEC,
  stateMeta,
  isLiveChange,
  isFailedStage,
  engineeringRunStatus,
  normalizedExecutionStatus,
  lifecycleStage,
  allowedActionsFor,
  validateTransition,
  describeChange,
  capabilitiesSchema
};
