// Starter prompts (docs/DESIGN.md → Starters): fixed prompts per stage, shown as chips where a chat is empty. Each says
// explicitly what a click does: a complete prompt is sent as it is, to the To: line's recipients (ChatGPT's
// suggestions); a template with a blank to finish ("Draft a one-page spec for …") fills the box for the owner to
// complete and send. Nothing is generated or inferred.

export type StarterStage = 'define' | 'design' | 'plan' | 'build';
/** `send`: sent on click; `fill`: a template whose blank the owner fills in the box (shown ending in "…"). */
export interface Starter { text: string; on: 'send' | 'fill' }

const send = (text: string): Starter => ({ text, on: 'send' });
const fill = (text: string): Starter => ({ text, on: 'fill' });

export const STARTERS: Record<StarterStage, readonly Starter[]> = {
  define: [
    fill('Draft a one-page spec for '),
    send('What are the riskiest assumptions in this idea?'),
    send('List the open questions we must answer before approving the spec.'),
  ],
  design: [
    send('Design the main flow from the approved spec.'),
    send('Sketch two layout options for the first screen.'),
    send('Check the mockups for keyboard access and contrast.'),
  ],
  plan: [
    send('Write the technical design for the approved spec.'),
    send('Break the approved features into small roadmap steps.'),
    send('Which steps need a technical design before they are Ready?'),
  ],
  build: [
    send('What is being built right now, and what is blocked?'),
    send('Plan the next tickets from the Ready steps.'),
    send('Summarise what merged since yesterday.'),
  ],
};

/** A chip's label: a template shows its blank as "…". */
export const starterLabel = (s: Starter) => (s.on === 'fill' ? `${s.text.trim()} …` : s.text);
