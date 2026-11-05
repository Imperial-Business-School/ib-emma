"use client";

import { useActionState, useState } from "react";
import {
  SAVE_STATE_INITIAL,
  type SaveState,
} from "@/lib/actionState";
import { updateExamDetailsActionState } from "../../actions";

type Programme = {
  id: number;
  name: string;
  programme_id: string;
  level: string;
};

// Inline editor for the non-marker, non-deadline properties of an exam
// shown on the admin exam page while the exam is still in setup. Fields
// mirror what CreateExamForm collects, pre-filled with the exam's
// current values. Marker reassignment, deadlines, exam date, and MCQ
// weighting-only edits remain in their own existing controls.
export function ExamDetailsForm({
  examId,
  initial,
  programmes,
}: {
  examId: number;
  initial: {
    name: string;
    code: string | null;
    module_name: string | null;
    academic_year: string | null;
    programme_id: number | null;
    sampling_mode: "standard" | "full";
    is_resit: boolean;
    mcq_enabled: boolean;
    mcq_weighting: string | null;
  };
  programmes: Programme[];
}) {
  const bound = updateExamDetailsActionState.bind(null, examId);
  const [state, formAction, pending] = useActionState<SaveState, FormData>(
    bound,
    SAVE_STATE_INITIAL,
  );
  const [mcqOn, setMcqOn] = useState(initial.mcq_enabled);

  return (
    <form action={formAction} className="space-y-4">
      <div className="grid gap-4 md:grid-cols-2">
        <label className="block text-sm">
          <span className="block text-xs font-medium text-slate-600">
            Exam name
          </span>
          <input
            name="name"
            defaultValue={initial.name}
            required
            className="mt-1 w-full rounded border px-3 py-2 text-sm"
          />
        </label>
        <label className="block text-sm">
          <span className="block text-xs font-medium text-slate-600">
            Module name
          </span>
          <input
            name="module_name"
            defaultValue={initial.module_name ?? ""}
            required
            className="mt-1 w-full rounded border px-3 py-2 text-sm"
          />
        </label>
        <label className="block text-sm">
          <span className="block text-xs font-medium text-slate-600">
            Module code
          </span>
          <input
            name="code"
            defaultValue={initial.code ?? ""}
            required
            className="mt-1 w-full rounded border px-3 py-2 text-sm"
          />
        </label>
        <label className="block text-sm">
          <span className="block text-xs font-medium text-slate-600">
            Academic year (YY/YY)
          </span>
          <input
            name="academic_year"
            defaultValue={initial.academic_year ?? ""}
            pattern="\d{2}/\d{2}"
            placeholder="26/27"
            required
            className="mt-1 w-full rounded border px-3 py-2 text-sm"
          />
        </label>
        <label className="block text-sm">
          <span className="block text-xs font-medium text-slate-600">
            Programme
          </span>
          <select
            name="programme_id"
            defaultValue={
              initial.programme_id != null ? String(initial.programme_id) : ""
            }
            required
            className="mt-1 w-full rounded border bg-white px-3 py-2 text-sm"
          >
            <option value="" disabled>
              — choose a programme —
            </option>
            {programmes.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.programme_id}, {p.level})
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 pt-5 text-sm">
          <input
            type="checkbox"
            name="is_resit"
            defaultChecked={initial.is_resit}
            className="h-4 w-4 accent-blue-600"
          />
          <span>Resit sitting</span>
        </label>
      </div>

      <fieldset className="rounded border bg-slate-50 p-3">
        <legend className="px-1 text-xs font-semibold uppercase text-slate-500">
          Second marking
        </legend>
        <label className="mt-2 flex items-start gap-2 text-sm">
          <input
            type="radio"
            name="sampling_mode"
            value="standard"
            defaultChecked={initial.sampling_mode === "standard"}
            className="mt-1"
          />
          <span>
            <strong>Standard sampling</strong> — min 10%, threshold grades,
            all fails
          </span>
        </label>
        <label className="mt-2 flex items-start gap-2 text-sm">
          <input
            type="radio"
            name="sampling_mode"
            value="full"
            defaultChecked={initial.sampling_mode === "full"}
            className="mt-1"
          />
          <span>
            <strong>Full second marking</strong> — second marker grades
            every paper
          </span>
        </label>
      </fieldset>

      <fieldset className="rounded border bg-slate-50 p-3">
        <legend className="px-1 text-xs font-semibold uppercase text-slate-500">
          MCQ element
        </legend>
        <label className="mt-2 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            name="mcq_enabled"
            checked={mcqOn}
            onChange={(e) => setMcqOn(e.currentTarget.checked)}
            className="h-4 w-4 accent-blue-600"
          />
          <span>This exam includes an MCQ element</span>
        </label>
        {mcqOn && (
          <label className="mt-3 block text-sm">
            <span className="block text-xs font-medium text-slate-600">
              MCQ weighting (%)
            </span>
            <input
              name="mcq_weighting"
              defaultValue={initial.mcq_weighting ?? ""}
              type="text"
              pattern="^\d+(\.\d{1,2})?$"
              inputMode="decimal"
              required={mcqOn}
              className="mt-1 w-40 rounded border px-3 py-2 text-sm"
            />
          </label>
        )}
      </fieldset>

      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={pending}
          className="rounded bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:cursor-not-allowed disabled:bg-slate-400"
        >
          {pending ? "Saving…" : "Save exam details"}
        </button>
        {state.ok && !state.error && (
          <span className="text-xs text-green-700">Saved.</span>
        )}
        {state.error && (
          <span className="text-xs text-red-700">{state.error}</span>
        )}
      </div>
    </form>
  );
}
