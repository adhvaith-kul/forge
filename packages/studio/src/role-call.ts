import type { ModelInput } from '#runtime';
import type { ProviderKind } from '#shared';

/**
 * The model one role's call uses, resolved once, when the message it answers is checked. The call uses this one, even
 * when the role's settings change while the message is being answered: a change applies to the next message.
 */
export interface RoleCall {
  provider: ProviderKind;
  model: string;
  /** Its context window, in tokens. */
  window: number;
  /** How it takes attachments, where that is known before the call. */
  modelInput: ModelInput | null;
}
