import { MAX_PROFILE_BYTES, MAX_PROFILE_REMOVAL_BYTES } from "@beaconsgg/protocol-types";
import {
  Body,
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Inject,
  Param,
  Post,
  UseGuards,
} from "@nestjs/common";
import type { ServerConfig } from "../config";
import { WriteRateLimitGuard } from "../common/rate-limit.guard";
import { PlayerReadRateLimitGuard } from "../common/read-rate-limit.guard";
import { SERVER_CONFIG } from "../settings/live-config";
import { refusal } from "../common/capability-http";
import { type ProfileRefusal, ProfilesService } from "./profiles.service";

/**
 * The HTTP refusal for a profile write the registry turned down: a non-advancing `version` is a
 * 409 that carries the held version, a blocked account a 403, a body over its cap a 413 with the
 * message mailbox and media use, and anything else a 400.
 */
function refused(result: ProfileRefusal, cap: { what: string; max: number }): HttpException {
  switch (result.error) {
    case "stale":
      return new HttpException(
        { ok: false, error: "stale", version: result.version },
        HttpStatus.CONFLICT,
      );
    case "tooLarge":
      return refusal(
        HttpStatus.PAYLOAD_TOO_LARGE,
        "tooLarge",
        `${cap.what} exceeds ${cap.max} bytes`,
      );
    case "denied":
      return refusal(HttpStatus.FORBIDDEN, "denied");
    case "invalid":
      return refusal(HttpStatus.BAD_REQUEST, "invalid");
  }
}

/**
 * The profiles capability endpoints (beacon.core `doc/spec/identity.md` §6): publish a self-signed
 * profile into the revocation registry (rate-limited; a non-advancing `version` → 409, a bad
 * signature → 400, a blocked account → 403, over the size cap → 413), resolve one by `did:key`
 * (an unguarded public read, the doc is self-signed), and take the player's signed removal (§6.3).
 * Unlike mailbox/media this route family has no capability gate — profiles are always on.
 */
@Controller()
export class ProfilesController {
  constructor(
    private readonly profiles: ProfilesService,
    @Inject(SERVER_CONFIG) private readonly config: Pick<ServerConfig, "host">,
  ) {}

  /**
   * Publish a self-signed profile (beacon.core `doc/spec/identity.md` §6) so the server can enforce
   * revocation. The body is verified + high-water-checked by the registry; a non-advancing
   * `version` is a 409 (so a replayed pre-revocation profile can't roll revocation back), a bad
   * signature a 400, a blocked account a 403, and a doc over `MAX_PROFILE_BYTES` a 413. The body
   * goes to the registry as received, not through the strict schema (see `publish`).
   */
  @Post("profiles")
  @UseGuards(WriteRateLimitGuard)
  async publish(@Body() body: unknown) {
    const result = await this.profiles.publish(body);
    if (!result.ok) throw refused(result, { what: "profile", max: MAX_PROFILE_BYTES });
    return { ok: true, id: result.profile.id, version: result.profile.version };
  }

  /**
   * Take the player's root-signed removal (beacon.core `doc/spec/identity.md` §6.3): the profile is
   * dropped and the account, the version and the revoked devices are kept. A removal made out to
   * another host or with a bad signature is a 400, a non-advancing `version` a 409 with the held
   * version, and a body over `MAX_PROFILE_REMOVAL_BYTES` a 413. Not behind the game gate or the
   * member list, like `POST /profiles`: a player who may not write here may still remove a profile.
   */
  @Post("profiles/remove")
  @UseGuards(WriteRateLimitGuard)
  async remove(@Body() body: unknown) {
    const result = await this.profiles.remove(body, this.config.host);
    if (!result.ok) {
      throw refused(result, { what: "profile removal", max: MAX_PROFILE_REMOVAL_BYTES });
    }
    return result;
  }

  /**
   * Resolve an account's public profile by its `did:key` (beacon.core `doc/spec/identity.md` §6) —
   * how another player looks up a scout owner's / contributor's display name + avatar. Unguarded
   * read (like `GET /rooms/:id`); the doc is self-signed, so the client verifies it. Only this
   * server's copy — cross-server aggregation is not built, so a 404 here just means "not published
   * to this server."
   */
  @Get("profiles/:id")
  @UseGuards(PlayerReadRateLimitGuard)
  resolve(@Param("id") id: string) {
    const profile = this.profiles.get(id);
    if (!profile) {
      throw new HttpException({ ok: false, error: "unknownProfile" }, HttpStatus.NOT_FOUND);
    }
    return profile;
  }
}
