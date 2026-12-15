import { AiClientLogo } from "../views/personal/AiClientLogo.js";
import type { ClientId } from "./onboarding/model.js";

export function ClientIcon({ id }: { id: ClientId }) {
  return (
    <span className={`v1-client-icon ${id}`} aria-hidden="true">
      <AiClientLogo id={id} />
    </span>
  );
}
