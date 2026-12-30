export type ReleaseNoteSectionKind = 'added';

export const LATEST_RELEASE = {
  version: '0.1.0',
  releasedAt: '2026-12-30',
  title: 'Initial desktop workspace',
  summary: 'Create connection profiles and organize local notes in a split workspace.',
  sections: [{
    kind: 'added' as const,
    items: [
      'Connection profiles and groups with passwords stored in the system-backed vault.',
      'Plain-text notes, saved folders, and a workspace that restores tabs and splits.',
      'Light, dark, and system themes, plus a local activity log.',
    ],
  }],
};

export const RELEASE_NOTES = [LATEST_RELEASE];
