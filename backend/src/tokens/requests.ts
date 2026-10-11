import { invalidBody } from '../platform/errors.js';
import { list, notBlank, object, text, uuid, type JsonObject } from '../platform/request.js';
import type { FaucetRequest, Submission } from './model.js';

/** POST /v1/dev/faucet/prepare: selected instruments and exact decimal amounts. */
export function faucetRequest(body: JsonObject): FaucetRequest {
  const amounts = list(body.amounts, (element) => {
    const item = object(element);
    const instrument = object(item?.instrument);
    const admin = text(instrument?.admin);
    const id = text(instrument?.id);
    const amount = text(item?.amount);
    if (!notBlank(admin) || !notBlank(id) || !notBlank(amount)) throw invalidBody();
    return { instrument: { admin, id }, amount };
  });
  if (amounts === null || amounts.length === 0) throw invalidBody();
  return { amounts };
}

export function faucetStatusPreparation(query: unknown): string | undefined {
  const value = object(query)?.preparationId;
  if (value === undefined) return undefined;
  const preparationId = uuid(value);
  if (preparationId === null) throw invalidBody();
  return preparationId;
}

/** POST /v1/dev/faucet/submit: the preparation id and the wallet's signature. */
export function faucetSubmission(body: JsonObject): Submission {
  const preparationId = uuid(body.preparationId);
  const signature = text(body.signature);
  if (preparationId === null || !notBlank(signature)) throw invalidBody();
  return { preparationId, signature };
}
