import Link from "next/link";
import { notFound } from "next/navigation";
import { getRequestOrigin } from "@/lib/origin";
import {
  EXAM_STATUS_LABEL,
  query,
  queryOne,
  type Exam,
  type Programme,
  type Submission,
  type User,
} from "@/lib/db";
import { STATUS_BADGE_CLASS } from "@/lib/examStatus";
import { sweepDeadlineStatuses } from "@/lib/deadlines";
import {
  adminOverrideGradeActionState,
  deferAdminCheckToFirstMarkerAction,
  sendFirstMarkingReviewEmailAction,
  deleteSeatAction,
  reassignMarkerAction,
  regenerateMarkerTokenAction,
  resetSeatsAction,
  setMcqScoreActionState,
  startPrimaryMarkingAction,
  startSecondaryMarkingAction,
  updateExamDateActionState,
  updateMcqWeightingAction,
  updatePrimaryDeadlineActionState,
  updateSecondaryDeadlineActionState,
} from "../../actions";
import { AbsenceToggleButton } from "./AbsenceToggleButton";
import { AddSeatForm } from "./AddSeatForm";
import { CopyUrlButton } from "./CopyUrlButton";
import { ScrollToTopOnMount } from "./ScrollToTopOnMount";
import { DeadlineForm } from "./DeadlineForm";
import { InlineSaveForm } from "./InlineSaveForm";
import { ResetSeatsForm } from "./ResetSeatsForm";
import { SampleToggle } from "./SampleToggle";
import { SeatUploadForm } from "./SeatUploadForm";
import { SubmitButton } from "@/components/SubmitButton";
import { computeWeightedGrade } from "@/lib/weighted";
import {
  CID_ORDER_ASC,
  CID_ORDER_DESC,
  SEAT_ORDER_ASC,
  SEAT_ORDER_DESC,
} from "@/lib/seatSort";
import { McqUploadPanel } from "./McqUploadPanel";
import { CanvasBuildPanel } from "./CanvasBuildPanel";
import { DeleteExamForm } from "./DeleteExamForm";
import { ExamDetailsForm } from "./ExamDetailsForm";
import { formatDateOnly, formatDateTime } from "@/lib/datetime";

export const dynamic = "force-dynamic";


type SeatSortKey =
  | "seat_asc"
  | "seat_desc"
  | "cid_asc"
  | "cid_desc"
  | "mcq_asc"
  | "mcq_desc"
  | "grade_asc"
  | "grade_desc"
  | "secondary_asc"
  | "secondary_desc"
  | "final_asc"
  | "final_desc";

const SEAT_SORT_SQL: Record<SeatSortKey, string> = {
  seat_asc: SEAT_ORDER_ASC,
  seat_desc: SEAT_ORDER_DESC,
  cid_asc: CID_ORDER_ASC,
  cid_desc: CID_ORDER_DESC,
  mcq_asc: "NULLIF(mcq_score, '')::float NULLS LAST, seat_number",
  mcq_desc: "NULLIF(mcq_score, '')::float DESC NULLS LAST, seat_number",
  grade_asc: "NULLIF(grade, '')::float NULLS LAST, seat_number",
  grade_desc: "NULLIF(grade, '')::float DESC NULLS LAST, seat_number",
  secondary_asc:
    "NULLIF(secondary_grade, '')::float NULLS LAST, seat_number",
  secondary_desc:
    "NULLIF(secondary_grade, '')::float DESC NULLS LAST, seat_number",
  final_asc: "NULLIF(final_grade, '')::float NULLS LAST, seat_number",
  final_desc:
    "NULLIF(final_grade, '')::float DESC NULLS LAST, seat_number",
};

function parseSeatSort(v: string | undefined): SeatSortKey {
  if (v && v in SEAT_SORT_SQL) return v as SeatSortKey;
  return "seat_asc";
}

export default async function AdminExamPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ sort?: string; started?: string }>;
}) {
  const { id } = await params;
  const sp = await searchParams;
  const examId = Number(id);
  if (!Number.isFinite(examId)) notFound();
  const seatSort = parseSeatSort(sp.sort);

  const origin = await getRequestOrigin();
  await sweepDeadlineStatuses({ origin, examId });

  const exam = await queryOne<Exam>("SELECT * FROM exams WHERE id = $1", [
    examId,
  ]);
  if (!exam) notFound();
  const primaryUrl = exam.primary_access_token
    ? `${origin}/m/${exam.id}/${exam.primary_access_token}`
    : null;
  const secondaryUrl = exam.secondary_access_token
    ? `${origin}/m/${exam.id}/${exam.secondary_access_token}`
    : null;

  const submissions = await query<Submission>(
    `SELECT * FROM submissions WHERE exam_id = $1 ORDER BY ${SEAT_SORT_SQL[seatSort]}`,
    [examId],
  );
  const programme = exam.programme_id
    ? ((await queryOne<Programme>(
        "SELECT * FROM programmes WHERE id = $1",
        [exam.programme_id],
      )) ?? null)
    : null;
  const allProgrammes =
    exam.status === "setup"
      ? await query<Programme>(
          "SELECT * FROM programmes ORDER BY lower(name)",
        )
      : [];
  const primaryMarker = exam.primary_marker_id
    ? ((await queryOne<User>("SELECT * FROM users WHERE id = $1", [
        exam.primary_marker_id,
      ])) ?? null)
    : null;
  const secondaryMarker = exam.secondary_marker_id
    ? ((await queryOne<User>("SELECT * FROM users WHERE id = $1", [
        exam.secondary_marker_id,
      ])) ?? null)
    : null;

  const totalSeats = submissions.length;
  const primaryGraded = submissions.filter((s) => s.grade !== null).length;
  const sampleCount = submissions.filter((s) => s.in_sample).length;
  const secondaryGraded = submissions.filter(
    (s) => s.in_sample && s.secondary_grade !== null,
  ).length;
  const showFinalColumn =
    exam.status === "review" ||
    exam.status === "complete" ||
    exam.status === "admin_check_required";
  const isAdminCheckRequired = exam.status === "admin_check_required";
  // Same denominator/numerator the second-marker submit uses to
  // decide the routing -- N of M sampled non-absent seats where both
  // markers gave a grade and the grades differ.
  const adminCheckDenominator = submissions.filter(
    (s) =>
      s.in_sample && !s.absent && s.grade != null && s.secondary_grade != null,
  ).length;
  const adminCheckNumerator = submissions.filter(
    (s) =>
      s.in_sample &&
      !s.absent &&
      s.grade != null &&
      s.secondary_grade != null &&
      s.grade !== s.secondary_grade,
  ).length;
  const adminCheckPercent =
    adminCheckDenominator > 0
      ? Math.round((adminCheckNumerator / adminCheckDenominator) * 100)
      : 0;
  const canStartMarking =
    exam.status === "setup" && totalSeats > 0 && exam.primary_marker_id;
  const isFirstMarkingReview = exam.status === "first_marking_review";
  const canDownloadCsv = exam.status === "complete";
  const justStarted =
    sp.started === "1" && exam.status === "primary_marking";

  // Backfill: show a one-off "Send first-marking review email" button
  // for exams whose first marker submitted BEFORE that email was wired
  // up and no first_marking_review_admins row exists in email_log yet.
  // Self-hiding once used.
  const firstMarkingDone = [
    "first_marking_review",
    "secondary_marking",
    "second_marking_overdue",
    "second_marking_late",
    "admin_check_required",
    "review",
    "complete",
  ].includes(exam.status);
  const firstMarkingReviewEmailSent = firstMarkingDone
    ? (
        (
          await queryOne<{ n: number }>(
            `SELECT COUNT(*)::int AS n FROM email_log
             WHERE exam_id = $1 AND kind = 'first_marking_review_admins'`,
            [exam.id],
          )
        )?.n ?? 0
      ) > 0
    : true;
  const showFirstMarkingReviewBackfill =
    firstMarkingDone && !firstMarkingReviewEmailSent;

  // Running mean / population std dev of the first marker's saved
  // grades, weighted by MCQ when MCQ is enabled -- matches what the
  // first marker sees in the footer of their own seats table, so the
  // admin can sanity-check the distribution alongside the marker.
  const gradedForStats = submissions
    .filter((s) => !s.absent && s.grade != null)
    .map((s) => {
      const weighted = computeWeightedGrade(
        s.final_grade ?? s.grade,
        s.mcq_score,
        exam.mcq_weighting,
        exam.mcq_enabled,
      );
      return weighted == null ? NaN : Number(weighted);
    })
    .filter((n) => Number.isFinite(n));
  const statsN = gradedForStats.length;
  const statsMean =
    statsN > 0
      ? gradedForStats.reduce((a, b) => a + b, 0) / statsN
      : null;
  const statsStd =
    statsN >= 2 && statsMean != null
      ? Math.sqrt(
          gradedForStats.reduce(
            (a, b) => a + (b - statsMean) * (b - statsMean),
            0,
          ) / statsN,
        )
      : null;
  const fmtStat = (n: number | null) =>
    n == null ? "N/A" : n.toFixed(2);

  return (
    <div className="space-y-8">
      {justStarted && (
        <>
          <ScrollToTopOnMount />
          <div className="rounded-lg border border-green-300 bg-green-50 p-5 text-center shadow-sm">
            <p className="text-lg font-semibold text-green-800">
              Exam setup complete. First marking in progress.
            </p>
          </div>
        </>
      )}
      {exam.status === "complete" && (
        <>
          <div className="rounded-lg border-2 border-green-400 bg-green-50 p-6 text-center shadow-sm">
            <p className="text-2xl font-bold text-green-800">
              ✓ Marking complete — ready for Canvas upload
            </p>
            <p className="mt-2 text-sm text-green-900">
              All grades have been finalised. Follow the steps below to
              upload grades to Canvas.
            </p>
          </div>
          <CanvasBuildPanel examId={exam.id} />
        </>
      )}
      <div className="flex items-start justify-between">
        <div>
          <Link href="/admin" className="text-sm text-blue-600 hover:underline">
            ← All exams
          </Link>
          <h1 className="mt-1 text-2xl font-bold">
            {exam.name}
            {exam.exam_date && (
              <span className="ml-2 text-base font-normal text-slate-500">
                ({formatDateOnly(exam.exam_date)})
              </span>
            )}
          </h1>
          {(exam.module_name || exam.code) && (
            <p className="text-sm text-slate-600">
              {exam.module_name ?? "—"}
              {exam.code && (
                <span className="text-slate-500"> ({exam.code})</span>
              )}
            </p>
          )}
          {(programme || exam.academic_year) && (
            <p className="text-sm text-slate-600">
              {programme?.name ?? "—"}
              {exam.academic_year && (
                <span className="text-slate-500">
                  {" "}
                  ({exam.academic_year})
                </span>
              )}
            </p>
          )}
          <p className="mt-2 flex flex-wrap items-center gap-2">
            <StatusBadge status={exam.status} />
            <span
              className={`rounded px-2 py-0.5 text-xs font-medium ${
                exam.is_resit
                  ? "bg-orange-100 text-orange-800"
                  : "bg-slate-100 text-slate-700"
              }`}
            >
              {exam.is_resit ? "Resit" : "Main sitting"}
            </span>
            <span className="text-xs text-slate-500">
              {exam.sampling_mode === "full"
                ? "Full second marking"
                : "Standard sampling (10% + boundaries)"}
            </span>
          </p>
        </div>
        <div className="flex flex-col items-end gap-2">
          {canDownloadCsv ? (
            <a
              href={`/api/exams/${exam.id}/canvas.xlsx`}
              className="rounded border bg-white px-3 py-2 text-sm font-medium hover:bg-slate-50"
            >
              Download Canvas gradebook
            </a>
          ) : (
            <span
              className="rounded border bg-slate-50 px-3 py-2 text-sm text-slate-400"
              title="Available once every seat has a final grade"
            >
              Download Canvas gradebook
            </span>
          )}
          <a
            href={`/api/exams/${exam.id}/audit.csv`}
            className="rounded border bg-white px-3 py-2 text-sm font-medium hover:bg-slate-50"
          >
            Download audit CSV
          </a>
        </div>
      </div>

      {exam.status === "setup" && (
        <section className="rounded-lg border bg-white shadow-sm">
          <details className="group">
            <summary className="flex cursor-pointer items-center justify-between px-6 py-4 hover:bg-slate-50">
              <div>
                <h2 className="text-lg font-semibold">Edit exam details</h2>
                <p className="mt-1 text-xs text-slate-500">
                  Change any of the exam&apos;s properties. Available only
                  before first marking begins.
                </p>
              </div>
              <span className="text-slate-400 group-open:hidden">▸</span>
              <span className="hidden text-slate-400 group-open:inline">▾</span>
            </summary>
            <div className="border-t p-6">
              <ExamDetailsForm
                examId={exam.id}
                initial={{
                  name: exam.name,
                  code: exam.code,
                  module_name: exam.module_name,
                  academic_year: exam.academic_year,
                  programme_id: exam.programme_id,
                  sampling_mode: exam.sampling_mode,
                  is_resit: exam.is_resit,
                  mcq_enabled: exam.mcq_enabled,
                  mcq_weighting: exam.mcq_weighting,
                }}
                programmes={allProgrammes.map((p) => ({
                  id: p.id,
                  name: p.name,
                  programme_id: p.programme_id,
                  level: p.level,
                }))}
              />
            </div>
          </details>
        </section>
      )}

      {showFirstMarkingReviewBackfill && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 shadow-sm">
          <h3 className="font-semibold text-amber-900">
            Missing notification
          </h3>
          <p className="mt-1 text-sm text-amber-900">
            The &quot;first marking complete&quot; email was not sent for
            this exam (it fires on first-marker submit, and this exam
            submitted before that email was wired up). Click below to send
            it now using the current template wording.
          </p>
          <form
            action={async () => {
              "use server";
              await sendFirstMarkingReviewEmailAction(exam.id);
            }}
            className="mt-3"
          >
            <SubmitButton
              label="Send first-marking review email"
              className="rounded bg-amber-700 px-3 py-2 text-sm font-medium text-white hover:bg-amber-800"
            />
          </form>
        </div>
      )}

      {isAdminCheckRequired && (
        <div className="rounded-lg border border-rose-300 bg-rose-50 p-5 shadow-sm">
          <h3 className="text-lg font-semibold text-rose-900">
            Admin check required
          </h3>
          <p className="mt-2 text-sm text-rose-900">
            After second marking, {adminCheckNumerator} of{" "}
            {adminCheckDenominator} exams ({adminCheckPercent}%) have been
            given a different grade to the first marker. Please discuss this
            with both markers, then adjust the grades in the table below
            accordingly. Alternatively, you may click the &apos;Defer to First
            Marker&apos; button if you are happy for them to resolve these
            grade discrepancies.
          </p>
          <form
            action={async () => {
              "use server";
              await deferAdminCheckToFirstMarkerAction(exam.id);
            }}
            className="mt-4"
          >
            <SubmitButton
              label="Defer to First Marker"
              className="rounded bg-rose-700 px-4 py-2 text-sm font-medium text-white hover:bg-rose-800"
            />
          </form>
        </div>
      )}

      {isFirstMarkingReview && (
        <div className="rounded-lg border border-purple-300 bg-purple-50 p-4">
          <h3 className="font-semibold text-purple-900">
            Review the second marking sample
          </h3>
          <p className="mt-1 text-sm text-purple-800">
            {sampleCount} of {totalSeats} seats are currently selected for
            second marking. Tick or untick the checkbox on any row below to
            add or remove a seat. Check the deadline and click{" "}
            <em>Save</em> if you need to change it. When you&apos;re happy,
            click &lsquo;Start Second Marking&rsquo;. The second marker will
            be sent a notification email.
          </p>
          <div className="mt-3">
            <span className="block text-xs font-medium text-purple-900">
              Second marker deadline
            </span>
            <DeadlineForm
              action={updateSecondaryDeadlineActionState.bind(null, exam.id)}
              name="secondary_deadline"
              defaultValue={exam.secondary_deadline_date ?? ""}
              minDate={
                exam.primary_deadline_date && exam.exam_date
                  ? exam.primary_deadline_date > exam.exam_date
                    ? exam.primary_deadline_date
                    : exam.exam_date
                  : (exam.primary_deadline_date ??
                    exam.exam_date ??
                    undefined)
              }
            />
          </div>
          <form
            action={async () => {
              "use server";
              await startSecondaryMarkingAction(exam.id);
            }}
            className="mt-4"
          >
            <SubmitButton
              label="Start Second Marking"
              disabled={sampleCount === 0}
              className="rounded bg-purple-700 px-3 py-2 text-sm font-medium text-white hover:bg-purple-800 disabled:cursor-not-allowed disabled:bg-slate-300"
            />
          </form>
        </div>
      )}

      {exam.status === "review" && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-4">
          <h3 className="font-semibold text-amber-900">
            Awaiting first marker review of discrepancies
          </h3>
          <p className="mt-1 text-sm text-amber-800">
            The first marker has been notified to resolve each discrepancy
            below. When they finish, the exam returns to <em>Ready for Canvas upload</em>.
          </p>
        </div>
      )}

      <section className="grid gap-4 md:grid-cols-2">
        <MarkerCard
          role="primary"
          examId={exam.id}
          marker={primaryMarker}
          completedAt={exam.primary_completed_at}
          shareUrl={primaryUrl}
          status={exam.status}
        />
        <MarkerCard
          role="secondary"
          examId={exam.id}
          marker={secondaryMarker}
          completedAt={exam.secondary_completed_at}
          shareUrl={secondaryUrl}
          status={exam.status}
        />
      </section>

      <section className="rounded-lg border bg-white p-4 shadow-sm">
        <p className="text-xs font-semibold uppercase text-slate-500">
          Exam date
        </p>
        {exam.exam_date && (
          <p className="mt-1 font-medium">{formatDateOnly(exam.exam_date)}</p>
        )}
        <DeadlineForm
          action={updateExamDateActionState.bind(null, exam.id)}
          name="exam_date"
          defaultValue={exam.exam_date ?? ""}
          helper="The date the exam is (or was) sat. Cannot be after either marking deadline."
          allowPast
          maxDate={
            exam.primary_deadline_date && exam.secondary_deadline_date
              ? exam.primary_deadline_date < exam.secondary_deadline_date
                ? exam.primary_deadline_date
                : exam.secondary_deadline_date
              : (exam.primary_deadline_date ??
                exam.secondary_deadline_date ??
                undefined)
          }
        />
      </section>

      <section className="grid gap-4 md:grid-cols-2">
        <div className="rounded-lg border bg-white p-4 shadow-sm">
          <p className="text-xs font-semibold uppercase text-slate-500">
            First marker deadline
          </p>
          {exam.primary_deadline_date && (
            <p className="mt-1 font-medium">
              10:00 on {formatDateOnly(exam.primary_deadline_date)} (UK time)
            </p>
          )}
          <DeadlineForm
            action={updatePrimaryDeadlineActionState.bind(null, exam.id)}
            name="primary_deadline"
            defaultValue={exam.primary_deadline_date ?? ""}
            helper="Deadline is 10:00 UK time on this date. Must be on or after the exam date and on or before the second marker deadline."
            minDate={exam.exam_date ?? undefined}
            maxDate={exam.secondary_deadline_date ?? undefined}
          />
        </div>
        <div className="rounded-lg border bg-white p-4 shadow-sm">
          <p className="text-xs font-semibold uppercase text-slate-500">
            Second marker deadline
          </p>
          {exam.secondary_deadline_date && (
            <p className="mt-1 font-medium">
              10:00 on {formatDateOnly(exam.secondary_deadline_date)} (UK time)
            </p>
          )}
          <DeadlineForm
            action={updateSecondaryDeadlineActionState.bind(null, exam.id)}
            name="secondary_deadline"
            defaultValue={exam.secondary_deadline_date ?? ""}
            helper="Deadline is 10:00 UK time on this date. Must be on or after the first marker deadline (and the exam date)."
            minDate={
              exam.exam_date && exam.primary_deadline_date
                ? exam.exam_date > exam.primary_deadline_date
                  ? exam.exam_date
                  : exam.primary_deadline_date
                : (exam.primary_deadline_date ??
                  exam.exam_date ??
                  undefined)
            }
          />
        </div>
      </section>

      <section className="rounded-lg border bg-white shadow-sm">
        {exam.status === "setup" && (
          <div className="border-b p-6">
            <h2 className="text-lg font-semibold">Add Seats</h2>
            <p className="mt-1 text-sm text-slate-600">
              Upload a two-column file (<code>Seat number</code>,{" "}
              <code>CID</code>) using the template linked below. Alternatively,
              students can be added individually.
              <br />
              <span className="mt-1 block">
                Note: CIDs must start with a zero (i.e. 0123456, not 123456).
              </span>
            </p>
            <div className="mt-2">
              <a
                href={`/api/exams/${exam.id}/seats-template.xlsx`}
                className="text-xs text-blue-600 hover:underline"
              >
                Download blank template (Excel)
              </a>
            </div>
            <SeatUploadForm examId={exam.id} />
            <div className="mt-6 flex justify-end">
              <ResetSeatsForm examId={exam.id} count={totalSeats} />
            </div>
          </div>
        )}
        <div className="border-b px-4 py-3">
          <h2 className="text-lg font-semibold">All Seats</h2>
          <p className="mt-1 text-xs text-slate-500">
            {totalSeats} total · first marker: {primaryGraded}/{totalSeats}
            {sampleCount > 0 && (
              <> · second marker: {secondaryGraded}/{sampleCount}</>
            )}
            {isFirstMarkingReview && (
              <>
                {" "}
                · Click the star to toggle whether a seat is in the
                second-marking sample.
              </>
            )}
          </p>
        </div>
        <div className="overflow-x-auto">
        <table className="w-full text-sm [&_td]:px-3 [&_th]:px-3">
          <thead className="border-b bg-slate-50 text-left text-slate-600">
            <tr>
              <th className="px-4 py-2">
                <SeatSortHeader
                  label="Seat"
                  asc="seat_asc"
                  desc="seat_desc"
                  current={seatSort}
                  buildHref={(s) => `/admin/exams/${exam.id}?sort=${s}`}
                />
              </th>
              <th className="px-4 py-2">
                <SeatSortHeader
                  label="CID"
                  asc="cid_asc"
                  desc="cid_desc"
                  current={seatSort}
                  buildHref={(s) => `/admin/exams/${exam.id}?sort=${s}`}
                />
              </th>
              <th className="px-4 py-2 text-center">Absent</th>
              {exam.mcq_enabled && (
                <th className="px-4 py-2">
                  <SeatSortHeader
                    label="MCQ score"
                    asc="mcq_asc"
                    desc="mcq_desc"
                    current={seatSort}
                    buildHref={(s) => `/admin/exams/${exam.id}?sort=${s}`}
                  />
                </th>
              )}
              <th className="px-4 py-2">
                <SeatSortHeader
                  label="First marker grade"
                  asc="grade_asc"
                  desc="grade_desc"
                  current={seatSort}
                  buildHref={(s) => `/admin/exams/${exam.id}?sort=${s}`}
                />
              </th>
              <th className="px-4 py-2">Feedback</th>
              <th className="px-4 py-2 text-center">Sample</th>
              <th className="px-4 py-2">
                <SeatSortHeader
                  label="Second marker grade"
                  asc="secondary_asc"
                  desc="secondary_desc"
                  current={seatSort}
                  buildHref={(s) => `/admin/exams/${exam.id}?sort=${s}`}
                />
              </th>
              <th className="px-4 py-2">Comments</th>
              {showFinalColumn && (
                <th className="px-4 py-2">
                  <SeatSortHeader
                    label="Final grade"
                    asc="final_asc"
                    desc="final_desc"
                    current={seatSort}
                    buildHref={(s) => `/admin/exams/${exam.id}?sort=${s}`}
                  />
                </th>
              )}
              {exam.mcq_enabled && (
                <th className="px-4 py-2">Weighted grade</th>
              )}
              <th className="px-4 py-2" />
            </tr>
          </thead>
          <tbody>
            {submissions.length === 0 && (
              <tr>
                <td
                  colSpan={
                    9 +
                    (showFinalColumn ? 1 : 0) +
                    (exam.mcq_enabled ? 1 : 0) +
                    (showFinalColumn && exam.mcq_enabled ? 1 : 0)
                  }
                  className="px-4 py-8 text-center text-slate-500"
                >
                  No seats uploaded yet.
                </td>
              </tr>
            )}
            {submissions.map((s) => {
              const needsResolution =
                showFinalColumn && s.in_sample && s.final_grade === null;
              const mismatch =
                s.in_sample &&
                s.grade !== null &&
                s.secondary_grade !== null &&
                s.grade !== s.secondary_grade;
              const rowClass = needsResolution
                ? "bg-amber-100"
                : mismatch
                  ? "bg-amber-50"
                  : "";
              return (
                <tr
                  key={s.id}
                  className={`border-b last:border-b-0 align-top ${rowClass}`}
                >
                  <td className="px-4 py-2 font-mono">{s.seat_number}</td>
                  <td className="px-4 py-2 font-mono">{s.cid}</td>
                  <td className="px-4 py-2 text-center">
                    <AbsenceToggleButton
                      examId={exam.id}
                      submissionId={s.id}
                      isAbsent={s.absent}
                      hasGrades={
                        s.grade !== null ||
                        s.secondary_grade !== null ||
                        s.final_grade !== null ||
                        s.mcq_score !== null
                      }
                    />
                  </td>
                  {exam.mcq_enabled && (
                    <td className="px-4 py-2">
                      {s.absent ? (
                        <span className="text-slate-400">n/a</span>
                      ) : (
                        <InlineSaveForm
                          action={setMcqScoreActionState.bind(
                            null,
                            exam.id,
                            s.id,
                          )}
                          defaultValue={s.mcq_score ?? ""}
                          name="mcq_score"
                          pattern="^\d+(\.\d{1,2})?$"
                          inputMode="decimal"
                          title="Number between 0 and 100 with up to 2 decimal places"
                        />
                      )}
                    </td>
                  )}
                  <td className="px-4 py-2">
                    {s.absent ? (
                      <span className="text-slate-400">—</span>
                    ) : (
                      <InlineSaveForm
                        action={adminOverrideGradeActionState.bind(
                          null,
                          exam.id,
                          s.id,
                          "grade",
                        )}
                        defaultValue={s.grade ?? ""}
                        pattern="^\d+(\.\d{1,2})?$"
                        inputMode="decimal"
                        title={
                          s.override_note ??
                          "Admin override — type a new grade and save"
                        }
                      />
                    )}
                  </td>
                  <td className="px-4 py-2 text-slate-700">
                    {s.primary_comment ?? <span className="text-slate-400">—</span>}
                  </td>
                  <td className="px-4 py-2 text-center">
                    {isFirstMarkingReview ? (
                      <SampleToggle
                        examId={exam.id}
                        submissionId={s.id}
                        initialChecked={s.in_sample}
                      />
                    ) : (
                      <input
                        type="checkbox"
                        checked={s.in_sample}
                        disabled
                        readOnly
                        aria-label={s.in_sample ? "In sample" : "Not in sample"}
                        title={s.in_sample ? "In sample" : "Not in sample"}
                        className="h-4 w-4 accent-blue-600"
                      />
                    )}
                  </td>
                  <td className="px-4 py-2">
                    {s.absent ? (
                      <span className="text-slate-400">—</span>
                    ) : (
                      <InlineSaveForm
                        action={adminOverrideGradeActionState.bind(
                          null,
                          exam.id,
                          s.id,
                          "secondary_grade",
                        )}
                        defaultValue={s.secondary_grade ?? ""}
                        pattern="^\d+(\.\d{1,2})?$"
                        inputMode="decimal"
                        title={
                          s.override_note ??
                          "Admin override — type a new grade and save"
                        }
                      />
                    )}
                  </td>
                  <td className="px-4 py-2 text-slate-700">
                    {s.in_sample ? (
                      (s.secondary_comment ?? (
                        <span className="text-slate-400">—</span>
                      ))
                    ) : (
                      <span className="text-slate-300">n/a</span>
                    )}
                  </td>
                  {showFinalColumn && (
                    <td className="px-4 py-2">
                      {s.absent ? (
                        <span className="text-slate-400">—</span>
                      ) : (
                        <InlineSaveForm
                          action={adminOverrideGradeActionState.bind(
                            null,
                            exam.id,
                            s.id,
                            "final_grade",
                          )}
                          defaultValue={s.final_grade ?? ""}
                          placeholder={needsResolution ? "resolve" : "—"}
                          pattern="^\d+(\.\d{1,2})?$"
                          inputMode="decimal"
                          title={
                            needsResolution
                              ? "Awaiting first marker resolution — admin can also enter a final grade here"
                              : (s.override_note ??
                                "Admin override — type a new grade and save")
                          }
                          inputClassName={`w-20 rounded border px-2 py-1 text-sm ${needsResolution ? "border-amber-400" : ""}`}
                        />
                      )}
                    </td>
                  )}
                  {exam.mcq_enabled && (
                    <td className="px-4 py-2 font-medium">
                      {s.absent ? (
                        <span className="text-slate-400">—</span>
                      ) : (
                        (computeWeightedGrade(
                          s.final_grade ?? s.grade,
                          s.mcq_score,
                          exam.mcq_weighting,
                          exam.mcq_enabled,
                        ) ?? <span className="text-slate-400">—</span>)
                      )}
                    </td>
                  )}
                  <td className="px-4 py-2 text-right">
                    {exam.status === "setup" && (
                      <form
                        action={async () => {
                          "use server";
                          await deleteSeatAction(exam.id, s.id);
                        }}
                      >
                        <SubmitButton
                          label="Remove"
                          className="text-xs text-red-600 hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                        />
                      </form>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>
        {exam.status === "setup" && (
          <div className="border-t p-4">
            <AddSeatForm examId={exam.id} />
          </div>
        )}
        <div className="flex flex-wrap gap-x-6 gap-y-1 border-t bg-slate-50 px-4 py-3 text-sm text-slate-700">
          <span>
            <span className="text-slate-500">Mean</span>
            {exam.mcq_enabled ? (
              <span className="text-slate-500"> (weighted)</span>
            ) : null}
            :{" "}
            <span className="font-semibold text-slate-900">
              {fmtStat(statsMean)}
            </span>
          </span>
          <span>
            <span className="text-slate-500">Std dev</span>
            {exam.mcq_enabled ? (
              <span className="text-slate-500"> (weighted)</span>
            ) : null}
            :{" "}
            <span className="font-semibold text-slate-900">
              {fmtStat(statsStd)}
            </span>
          </span>
          <span className="text-slate-500">
            over {statsN} saved grade{statsN === 1 ? "" : "s"}
          </span>
        </div>
      </section>

      {exam.mcq_enabled && (
        <section className="rounded-lg border bg-white p-6 shadow-sm">
          <h2 className="text-lg font-semibold">MCQ element</h2>
          <p className="mt-1 text-sm text-slate-600">
            MCQ scores contribute to each student&apos;s weighted grade at
            the configured weighting. Weighting can be updated at any time.
          </p>
          <form
            action={async (fd) => {
              "use server";
              await updateMcqWeightingAction(exam.id, fd);
            }}
            className="mt-3 flex flex-wrap items-end gap-2"
          >
            <label className="text-sm">
              <span className="block text-xs font-medium text-slate-600">
                Weighting (%)
              </span>
              <input
                name="mcq_weighting"
                type="text"
                defaultValue={exam.mcq_weighting ?? ""}
                pattern="^\d+(\.\d{1,2})?$"
                inputMode="decimal"
                className="mt-1 w-40 rounded border px-3 py-2 text-sm"
              />
            </label>
            <SubmitButton
              label="Save weighting"
              className="rounded bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:cursor-not-allowed disabled:bg-slate-400"
            />
          </form>
          {exam.status === "setup" && (
            <div className="mt-4">
              <McqUploadPanel examId={exam.id} />
            </div>
          )}
        </section>
      )}

      {canStartMarking && (
        <section className="rounded-lg border bg-white p-6 shadow-sm">
          <form
            action={async () => {
              "use server";
              await startPrimaryMarkingAction(exam.id);
            }}
          >
            <SubmitButton
              label="Start first marking"
              className="rounded bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-400"
            />
            <p className="mt-2 text-xs text-slate-500">
              Sampling mode locks at this point. Send the first marker URL
              shown above to {primaryMarker?.email ?? "the first marker"}.
            </p>
          </form>
        </section>
      )}

      <section className="border-t pt-6">
        <details className="text-sm">
          <summary className="cursor-pointer text-slate-500 hover:text-slate-900">
            Danger zone
          </summary>
          <div className="mt-3 rounded-lg border border-red-200 bg-red-50 p-4">
            <DeleteExamForm examId={exam.id} examName={exam.name} />
          </div>
        </details>
      </section>
    </div>
  );
}

function MarkerCard({
  role,
  examId,
  marker,
  completedAt,
  shareUrl,
  status,
}: {
  role: "primary" | "secondary";
  examId: number;
  marker: User | null;
  completedAt: string | null;
  shareUrl: string | null;
  status: Exam["status"];
}) {
  const heading = role === "primary" ? "First marker" : "Second marker";
  const activeNow =
    (role === "primary" &&
      (status === "primary_marking" || status === "review")) ||
    (role === "secondary" && status === "secondary_marking");
  const hint =
    role === "primary"
      ? status === "setup"
        ? "Send once you click Start first marking."
        : status === "primary_marking"
          ? "Send this URL to the first marker."
          : status === "review"
            ? "Send this URL to the first marker to resolve discrepancies."
            : "First marking is finished."
      : status === "setup" ||
          status === "primary_marking" ||
          status === "first_marking_review"
        ? "Send once you click Start second marking."
        : status === "secondary_marking"
          ? "Send this URL to the second marker."
          : "Second marking is finished.";

  return (
    <div className="rounded-lg border bg-white p-4 shadow-sm">
      <div className="flex items-center justify-between">
        <p className="text-xs font-semibold uppercase text-slate-500">
          {heading}
        </p>
        {activeNow && (
          <span className="rounded bg-blue-100 px-1.5 py-0.5 text-xs font-medium text-blue-800">
            Active
          </span>
        )}
      </div>
      {marker ? (
        <>
          <p className="mt-1 font-medium">{marker.name ?? marker.email}</p>
          {marker.name && (
            <p className="text-sm text-slate-600">{marker.email}</p>
          )}
          {completedAt && (
            <p className="mt-1 text-xs text-green-700">
              Completed {formatDateTime(completedAt)}
            </p>
          )}
        </>
      ) : (
        <p className="mt-1 text-sm text-slate-400">Not set</p>
      )}

      {shareUrl && (
        <div className="mt-3">
          <p className="text-xs text-slate-500">Marker URL</p>
          <div className="mt-1 flex items-center gap-2">
            <input
              readOnly
              value={shareUrl}
              className="min-w-0 flex-1 rounded border bg-slate-50 px-2 py-1 font-mono text-xs"
            />
            <CopyUrlButton url={shareUrl} />
          </div>
          <p className="mt-1 text-xs text-slate-500">{hint}</p>
          <details className="mt-2 text-xs text-slate-600">
            <summary className="cursor-pointer hover:text-slate-900">
              Regenerate URL (invalidates the previous link)
            </summary>
            <form
              action={async () => {
                "use server";
                await regenerateMarkerTokenAction(examId, role);
              }}
              className="mt-2"
            >
              <SubmitButton
                label="Regenerate"
                className="rounded border bg-white px-2 py-1 text-xs hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              />
            </form>
          </details>
        </div>
      )}

      <details className="mt-3 text-xs text-slate-600">
        <summary className="cursor-pointer hover:text-slate-900">
          Reassign marker
        </summary>
        <form
          action={async (fd) => {
            "use server";
            await reassignMarkerAction(examId, role, fd);
          }}
          className="mt-2 flex flex-col gap-2"
        >
          <input
            type="email"
            name="email"
            required
            placeholder="email@imperial.ac.uk"
            className="rounded border px-2 py-1 text-sm"
          />
          <input
            name="name"
            placeholder="Name (optional)"
            className="rounded border px-2 py-1 text-sm"
          />
          <SubmitButton
            label="Save"
            className="rounded border bg-white px-2 py-1 text-xs hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
          />
        </form>
      </details>
    </div>
  );
}

function StatusBadge({ status }: { status: Exam["status"] }) {
  return (
    <span
      className={`rounded px-2 py-0.5 text-xs font-medium ${STATUS_BADGE_CLASS[status]}`}
    >
      {EXAM_STATUS_LABEL[status]}
    </span>
  );
}

function SeatSortHeader({
  label,
  asc,
  desc,
  current,
  buildHref,
}: {
  label: string;
  asc: SeatSortKey;
  desc: SeatSortKey;
  current: SeatSortKey;
  buildHref: (sort: SeatSortKey) => string;
}) {
  const next: SeatSortKey =
    current === asc ? desc : desc && current === desc ? asc : asc;
  const arrow =
    current === asc ? " ↑" : current === desc ? " ↓" : "";
  return (
    <Link href={buildHref(next)} className="hover:text-slate-900">
      {label}
      <span className="text-slate-400">{arrow || " ↕"}</span>
    </Link>
  );
}
