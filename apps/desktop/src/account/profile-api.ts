import {
  accountDetailsSchema,
  emailUpdatesPreferenceSchema,
  type AccountDetails
} from "@koed-labs/shared/account";

async function readJson(response: Response) {
  if (!response.ok) throw new Error("Account profile unavailable");
  return response.json();
}

export function createAccountProfileApi(origin: string) {
  const request = (path: string, accessToken: string, input?: object) =>
    fetch(new URL(path, origin), {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(input ? { "Content-Type": "application/json" } : {})
      },
      ...(input ? { method: "PUT", body: JSON.stringify(input) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(5000)
    });
  return {
    async getProfile(accessToken: string, userId: string) {
      const response = await request("/v1/account/profile", accessToken);
      const profile = accountDetailsSchema.parse(await readJson(response));
      if (profile.userId !== userId)
        throw new Error("Unexpected account profile");
      return profile;
    },
    async recordSignupOptIn(
      accessToken: string,
      current: AccountDetails["emailUpdates"]
    ) {
      const response = await request(
        "/v1/account/signup-email-updates",
        accessToken,
        {
          email: current.email,
          noticeVersion: current.noticeVersion,
          noticeText: current.noticeText
        }
      );
      const updated = emailUpdatesPreferenceSchema.parse(
        await readJson(response)
      );
      if (
        !updated.subscribed ||
        updated.revision !== 1 ||
        updated.email !== current.email
      )
        throw new Error("Unexpected sign-up preference");
      return updated;
    },
    async setEmailUpdates(
      accessToken: string,
      subscribed: boolean,
      current: AccountDetails["emailUpdates"]
    ) {
      const response = await request("/v1/account/email-updates", accessToken, {
        subscribed,
        expectedRevision: current.revision,
        ...(subscribed
          ? {
              email: current.email,
              noticeVersion: current.noticeVersion,
              noticeText: current.noticeText
            }
          : {})
      });
      if (response.status === 409) return null;
      const updated = emailUpdatesPreferenceSchema.parse(
        await readJson(response)
      );
      if (
        updated.subscribed !== subscribed ||
        updated.revision < current.revision
      ) {
        throw new Error("Unexpected email updates preference");
      }
      return updated;
    }
  };
}
