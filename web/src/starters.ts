// Starter prompts (docs/DESIGN.md → Starters): fixed templates per stage, shown as chips where a chat is empty. Picking
// one only fills the composer; the owner edits and sends it. Nothing is generated or inferred.

export type StarterStage = 'define' | 'design' | 'build';

export const STARTERS: Record<StarterStage, readonly string[]> = {
  define: [
    'Draft a one-page spec for ',
    'What are the riskiest assumptions in this idea?',
    'List the open questions we must answer before approving the spec.',
  ],
  design: [
    'Design the main flow from the approved spec.',
    'Sketch two layout options for the first screen.',
    'Check the mockups for keyboard access and contrast.',
  ],
  build: [
    'What is being built right now, and what is blocked?',
    'Plan the next tickets from the Ready steps.',
    'Summarise what merged since yesterday.',
  ],
};
