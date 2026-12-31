import { useState } from "react";

export function MemberSelect({
    name,
    members,
    initialId,
    placeholder,
}: {
    name: string;
    members: { id: string; handle: string }[];
    initialId: string;
    placeholder: string;
}) {
    const [choice, setChoice] = useState({ id: initialId, generation: 0 });
    // Keep native defaultSelected for draft detection. Remount only when the
    // chosen option disappears, before the browser can select a substitute.
    if (choice.id && !members.some((member) => member.id === choice.id))
        setChoice({ id: "", generation: choice.generation + 1 });
    return (
        <select
            key={choice.generation}
            name={name}
            required
            defaultValue={choice.id}
            onChange={(event) =>
                setChoice({ ...choice, id: event.target.value })
            }
        >
            <option value="" disabled>
                {placeholder}
            </option>
            {members.map((member) => (
                <option key={member.id} value={member.id}>
                    {member.handle}
                </option>
            ))}
        </select>
    );
}
