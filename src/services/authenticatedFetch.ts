import { auth } from './firebase/config';
import {
  executeAuthenticatedFetch,
  AuthenticatedFetchOptions,
  SessionExpiredError,
  isSessionExpiredError,
  SESSION_EXPIRED_EVENT,
  AuthSessionEventDetail,
} from './authenticatedFetchCore';

export {
  SessionExpiredError,
  isSessionExpiredError,
  SESSION_EXPIRED_EVENT,
  type AuthenticatedFetchOptions,
  type AuthSessionEventDetail,
};

export async function authenticatedFetch(
  url: string,
  options: AuthenticatedFetchOptions = {}
): Promise<Response> {
  return executeAuthenticatedFetch({
    url,
    options,
    getUser: () => auth.currentUser,
    fetchImpl: (input, init) => fetch(input, init),
  });
}
