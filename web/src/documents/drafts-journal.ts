import { useEffect, useRef, useState } from "react";
import { uuid } from "../uuid.ts";
import { replace } from "./draft-store.ts";
import { announce, branch, type Entry, type Draft } from "./drafts.ts";
import type { Recovery } from "./drafts-open.tsx";

export function useJournal(recovery?: Recovery) {
    const [writer] = useState(uuid);
    const [state, setState] = useState<"error" | "local" | "writing" | "empty">(
        recovery?.unavailable ? "error" : "empty",
    );
    const vault = useRef(recovery?.vault);
    const stored = useRef<Entry | undefined>(undefined);
    const tail = useRef(Promise.resolve(true));
    const generation = useRef(0);
    useEffect(() => {
        if (recovery) return announce(writer);
    }, [writer, recovery]);
    function enqueue(next?: Entry, claim?: Entry, barrier = false) {
        const key = vault.current?.key;
        const ticket = ++generation.current;
        if (next) setState("writing");
        // A newer edit can supersede a queued keystroke but not a receipt
        // checkpoint, an explicit discard, or an atomic branch transfer.
        const write = tail.current.then(async () => {
            if (!barrier && ticket !== generation.current) return true;
            try {
                await replace(claim ?? stored.current, next, key);
                stored.current = next;
                if (ticket === generation.current)
                    setState(next ? "local" : "empty");
                return true;
            } catch {
                if (ticket === generation.current) setState("error");
                return false;
            }
        });
        tail.current = write;
        return write;
    }
    function persist(
        draft: Draft,
        base: Entry["base"],
        pending?: Entry["pending"],
        barrier = false,
        claim?: Entry,
    ) {
        if (!vault.current) return Promise.resolve(false);
        const value = branch(vault.current, writer, draft, base, pending);
        if (claim?.requiresEdit) value.requiresEdit = true;
        return enqueue(value, claim, barrier);
    }
    return {
        vault,
        state,
        persist,
        clear: () => enqueue(undefined, undefined, true),
    };
}
