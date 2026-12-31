import {
    useEffect,
    useId,
    useRef,
    useState,
    type ReactNode,
    type SubmitEvent,
} from "react";
import { X } from "lucide-react";
import { message } from "./api.ts";

export function Brand() {
    return (
        <span className="brand">
            <svg
                width="36"
                height="36"
                viewBox="0 0 36 36"
                fill="none"
                aria-hidden="true"
            >
                <path d="m2 12 16-9 16 9-16 9z" fill="currentColor" />
                <path
                    d="m2 18 16 9 16-9M2 24l16 9 16-9"
                    stroke="currentColor"
                    strokeWidth="2.6"
                    strokeLinejoin="round"
                />
                <path
                    d="m11.5 12 4.5 2.6 8.5-5.1"
                    stroke="var(--paper)"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                />
            </svg>
            悉地<span lang="en">Siddhi</span>
        </span>
    );
}
export function Notice({ children }: { children: ReactNode }) {
    return (
        <p role="alert" className="notice">
            {children}
        </p>
    );
}
export function Dialog({
    title,
    onClose,
    children,
}: {
    title: string;
    onClose: () => void;
    children: ReactNode;
}) {
    const ref = useRef<HTMLDialogElement>(null);
    const label = useId();
    useEffect(() => {
        const dialog = ref.current!;
        const opener = document.activeElement;
        dialog.showModal();
        dialog
            .querySelector<HTMLElement>(
                "input:not([type=checkbox]),textarea,select",
            )
            ?.focus();
        return () => {
            dialog.close();
            if (opener instanceof HTMLElement && opener.isConnected)
                opener.focus({ preventScroll: true });
        };
    }, []);
    return (
        <dialog ref={ref} aria-labelledby={label} onCancel={onClose}>
            <div className="dialog-heading">
                <h2 id={label}>{title}</h2>
                <button
                    type="button"
                    className="icon"
                    aria-label="关闭"
                    onClick={onClose}
                >
                    <X />
                </button>
            </div>
            {children}
        </dialog>
    );
}
export function Form({
    onSubmit,
    submit,
    children,
    danger = false,
    className = "stack",
}: {
    onSubmit: (data: FormData) => Promise<void>;
    submit: string;
    children?: ReactNode;
    danger?: boolean;
    className?: string;
}) {
    const [error, setError] = useState("");
    const [pending, setPending] = useState(false);
    async function handle(event: SubmitEvent<HTMLFormElement>) {
        event.preventDefault();
        if (pending) return;
        setPending(true);
        setError("");
        try {
            await onSubmit(new FormData(event.currentTarget));
        } catch (reason) {
            setError(message(reason));
        } finally {
            setPending(false);
        }
    }
    return (
        <form className={className} onSubmit={handle} aria-busy={pending}>
            {children}
            {error && <Notice>{error}</Notice>}
            <button
                className={danger ? "danger" : "primary"}
                type="submit"
                disabled={pending}
            >
                {pending ? "处理中…" : submit}
            </button>
        </form>
    );
}
