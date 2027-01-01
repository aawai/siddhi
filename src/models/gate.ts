import type { Pool } from "pg";
import type {
    ModelPurpose,
    OriginPermission,
    SourceKind,
} from "../../shared/providers.ts";
import { Rejection } from "../write.ts";

type Target = { origin: string; kind: SourceKind };
type Flight = { providerId: string; purpose: ModelPurpose; target?: Target };
function originKey(target: Target) {
    return target.kind + " " + target.origin;
}

// One process owns a data root. Queue only the final commit + starting the
// transport, never DNS, a network response, or the lifetime of the stream.
const instances = new WeakMap<Pool, Map<string, Gate>>();
export function modelGate(pool: Pool, workspaceId: string) {
    let local = instances.get(pool);
    if (!local) {
        local = new Map();
        instances.set(pool, local);
    }
    const key = workspaceId.toLowerCase();
    let gate = local.get(key);
    if (!gate) {
        gate = new Gate();
        local.set(key, gate);
    }
    return gate;
}
class Gate {
    private last = Promise.resolve();
    private flights = new Map<AbortController, Flight>();
    private jobs = new Map<
        string,
        { controller: AbortController; origins: Set<string> }
    >();
    async decide<T>(fn: () => Promise<T>) {
        const waiting = this.last;
        let release!: () => void;
        this.last = new Promise<void>((done) => {
            release = done;
        });
        await waiting;
        try {
            return await fn();
        } finally {
            release();
        }
    }
    track(
        providerId: string,
        purpose: ModelPurpose,
        signal: AbortSignal,
        runId?: string,
    ) {
        const own = new AbortController();
        const flight: Flight = { providerId, purpose };
        this.flights.set(own, flight);
        return {
            signal: AbortSignal.any([signal, own.signal]),
            bind: (target: Target) => {
                flight.target = target;
                if (runId) this.jobs.get(runId)?.origins.add(originKey(target));
            },
            cancel: () => own.abort(),
            done: () => this.flights.delete(own),
        };
    }
    watch(runId: string, controller: AbortController) {
        if (this.jobs.has(runId))
            throw new Rejection(
                409,
                "MODEL_CHANNEL_BUSY",
                "本次运行已有受控通道",
            );
        this.jobs.set(runId, { controller, origins: new Set() });
        return () => this.jobs.delete(runId);
    }
    stopRun(id: string) {
        this.jobs.get(id)?.controller.abort();
    }
    runsFor(target: Target) {
        const ids: string[] = [];
        const key = originKey(target);
        for (const [id, job] of this.jobs)
            if (job.origins.has(key)) ids.push(id);
        return ids;
    }
    stopFlights(filter?: string | OriginPermission) {
        for (const [controller, flight] of this.flights) {
            if (typeof filter === "string" && flight.providerId !== filter)
                continue;
            if (
                typeof filter === "object" &&
                (flight.purpose !== filter.purpose ||
                    flight.target?.origin !== filter.origin ||
                    flight.target.kind !== filter.kind)
            )
                continue;
            controller.abort();
        }
    }
    close() {
        this.stopFlights();
        for (const { controller } of this.jobs.values()) controller.abort();
    }
}
