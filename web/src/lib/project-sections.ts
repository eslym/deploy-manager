export const projectSections = ['Overview', 'History', 'Webhooks', 'Settings'] as const;
export type ProjectSection = (typeof projectSections)[number];
