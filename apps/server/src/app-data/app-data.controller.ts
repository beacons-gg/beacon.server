import { appDataUploadSchema, type DidKey, type OpEnvelope } from "@beaconsgg/protocol-types";
import type {
  AppDataCheckResult,
  AppDataDeleteResult,
  AppDataFetchResult,
  AppDataPutResult,
  AppDataReadersResult,
} from "@beaconsgg/protocol-types";
import { Body, Controller, Post, Req, UseGuards } from "@nestjs/common";
import type { ZodType } from "zod";
import { notFound, parseParams } from "../common/capability-http";
import { type ClientKeyRequest, clientKey } from "../common/client-key";
import { GameGate } from "../common/game-gate";
import { NonceService } from "../common/nonce.service";
import { WriteRateLimitGuard } from "../common/rate-limit.guard";
import { SignedReadRateLimitGuard } from "../common/read-rate-limit.guard";
import { SignedRequestGate } from "../common/signed-request-gate";
import { SIGNED_ROUTES } from "../common/signed-routes";
import { AppDataService } from "./app-data.service";

/** A signed route whose params name the server the request is for. */
interface Route<P> {
  op: string;
  params: ZodType<P>;
}

/**
 * The app data endpoints (beacon.core `doc/spec/app-data.md` §4). Each takes a signed envelope that
 * names this server in `host`, and all but the deletion of everything name a game. When the feature
 * is off the routes 404.
 *
 * **The owner can always read and delete.** A check, a fetch and both kinds of deletion answer an
 * account the operator blocked or removed from the members, and for a game this server no longer
 * admits. A save and a reader list are writes like any other. A revoked device gets neither.
 */
@Controller()
export class AppDataController {
  constructor(
    private readonly appData: AppDataService,
    private readonly gate: SignedRequestGate,
    private readonly nonce: NonceService,
    private readonly games: GameGate,
  ) {}

  /** Describe the player's saves in one game, without their bodies. */
  @Post("appdata/check")
  @UseGuards(SignedReadRateLimitGuard)
  async check(@Body() body: unknown): Promise<AppDataCheckResult> {
    const { signed, game, params } = this.fromOwner(body, SIGNED_ROUTES["appdata/check"]);
    return this.nonce.readOnce(signed, () => this.appData.check(signed.actor, game, params.names));
  }

  /** One of the player's saves, with its encrypted body. */
  @Post("appdata/fetch")
  @UseGuards(SignedReadRateLimitGuard)
  async fetch(@Body() body: unknown): Promise<AppDataFetchResult> {
    const { signed, game, params } = this.fromOwner(body, SIGNED_ROUTES["appdata/fetch"]);
    return this.nonce.readOnce(signed, () => this.appData.fetch(signed.actor, game, params.name));
  }

  /**
   * Store a save, or the record that one was deleted. No nonce log: the write names the record it
   * replaces, so the same request again finds the record it made and answers the same.
   */
  @Post("appdata")
  @UseGuards(WriteRateLimitGuard)
  async put(@Body() body: unknown, @Req() req: ClientKeyRequest): Promise<AppDataPutResult> {
    this.assertEnabled();
    const route = SIGNED_ROUTES.appdata;
    const { env: sent, data } = parseParams(appDataUploadSchema, body);
    const { actor, env } = isDeletion(sent)
      ? this.gate.verifyOwner(sent, route.op)
      : this.gate.verifyWrite(sent, route.op);
    if (isDeletion(env)) this.games.requireGame(env.game);
    else this.games.assertAdmits(env.game);
    const params = this.paramsOf(env, route);
    return this.appData.put(actor, env.game, params, data, clientKey(req));
  }

  /** Store a newer list of the linked devices that can open a game's saves. */
  @Post("appdata/readers")
  @UseGuards(WriteRateLimitGuard)
  async readers(
    @Body() body: unknown,
    @Req() req: ClientKeyRequest,
  ): Promise<AppDataReadersResult> {
    this.assertEnabled();
    const route = SIGNED_ROUTES["appdata/readers"];
    const { actor, env } = this.gate.verifyWrite(body, route.op);
    this.games.assertAdmits(env.game);
    const { readers } = this.paramsOf(env, route);
    return this.appData.putReaders(actor, env.game, readers, clientKey(req));
  }

  /**
   * Delete every save of the player, in every game. Idempotent by the envelope's nonce, unlike the
   * other writes: run twice, it would delete what the player saved in between.
   */
  @Post("appdata/delete")
  @UseGuards(WriteRateLimitGuard)
  async delete(@Body() body: unknown, @Req() req: ClientKeyRequest): Promise<AppDataDeleteResult> {
    const { signed } = this.fromOwner(body, SIGNED_ROUTES["appdata/delete"]);
    return this.nonce.idempotentResult(signed, () =>
      this.appData.deleteAll(signed.actor, signed.env, clientKey(req)),
    );
  }

  /** Verify a request the owner can always make, and read the game and the params it names. */
  private fromOwner<P extends { host: string }>(
    body: unknown,
    route: Route<P>,
  ): { signed: { actor: DidKey; env: OpEnvelope }; game: string; params: P } {
    this.assertEnabled();
    const signed = this.gate.verifyOwner(body, route.op);
    const { game } = signed.env;
    this.games.requireGame(game);
    return { signed, game, params: this.paramsOf(signed.env, route) };
  }

  /** The params of a verified request, which has to be made out to this server. */
  private paramsOf<P extends { host: string }>(env: OpEnvelope, route: Route<P>): P {
    const params = parseParams(route.params, env.params);
    this.appData.assertHost(params.host);
    return params;
  }

  private assertEnabled(): void {
    if (!this.appData.enabled) notFound("this server keeps no app data");
  }
}

/**
 * Whether a `put` deletes a save, read before the params are parsed, because it decides who may send
 * it. The params schema holds a header that says so to the shape of a deletion, which has no body.
 */
function isDeletion(env: OpEnvelope): boolean {
  const { header } = env.params;
  return (
    typeof header === "object" && header !== null && "deleted" in header && header.deleted === true
  );
}
