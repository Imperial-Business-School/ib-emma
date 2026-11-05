"use server";

import { redirect } from "next/navigation";
import { getRequestOrigin } from "@/lib/origin";
import { revalidatePath } from "next/cache";
import { findOrCreateUser } from "@/lib/auth";
import { query, queryOne, randomToken, type Exam } from "@/lib/db";
import {
  notifyAdminsOfExamComplete,
  notifyAdminsOfFirstMarkingReview,
  notifyFirstMarkerOfDiscrepancies,
} from "@/lib/discrepancyEmails";
import { parseTabularFile } from "@/lib/tabular";
import { parseUkLocalDateTime, todayUkIsoDate } from "@/lib/datetime";
import {
  buildMarkerEmail,
  markerUrl,
  recordEmail,
} from "@/lib/deadlines";
import { type SaveState, toErrorState } from "@/lib/actionState";
import { requireAdmin } from "@/lib/actor";


// Deadlines are now stored as a bare 'YYYY-MM-DD' UK date. Overdue
// detection treats the deadline as passed once local UK time crosses
// midnight into the following date -- see endOfDeadlineDay().
function parseDeadline(input: FormDataEntryValue | null): string | null {
  const v = String(input ?? "").trim();
  if (!v) return null;
  const m = v.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) throw new Error("Deadline is not a valid date");
  return `${m[1]}-${m[2]}-${m[3]}`;
}

// Same as parseDeadline but refuses any date earlier than today (UK).
// Use when the caller is entering a NEW deadline. Stored past-date
// deadlines from earlier are read back unchanged.
function parseFutureDeadline(
  input: FormDataEntryValue | null,
  label: string,
): string | null {
  const d = parseDeadline(input);
  if (d && d < todayUkIsoDate()) {
    throw new Error(`${label} cannot be in the past`);
  }
  return d;
}

function parseEmail(input: FormDataEntryValue | null): string {
  const e = String(input ?? "").trim().toLowerCase();
  if (!e || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) {
    throw new Error("Please provide a valid email address");
  }
  return e;
}

function parseSamplingMode(v: FormDataEntryValue | null): "standard" | "full" {
  const s = String(v ?? "standard").trim();
  return s === "full" ? "full" : "standard";
}

export async function createExamAction(formData: FormData) {
  await requireAdmin();
  const name = String(formData.get("name") ?? "").trim();
  const code = String(formData.get("code") ?? "").trim();
  const moduleName = String(formData.get("module_name") ?? "").trim();
  const academicYearRaw =
    String(formData.get("academic_year") ?? "").trim() || null;
  const academicYear =
    academicYearRaw && /^\d{2}\/\d{2}$/.test(academicYearRaw)
      ? academicYearRaw
      : null;
  const samplingMode = parseSamplingMode(formData.get("sampling_mode"));
  // Exam date can be past OR future (an admin might backfill an exam
  // that has already been sat), so use the plain parser rather than
  // the future-only one used for marking deadlines.
  const examDate = parseDeadline(formData.get("exam_date"));
  const primaryDeadline = parseFutureDeadline(
    formData.get("primary_deadline"),
    "First marker deadline",
  );
  const secondaryDeadline = parseFutureDeadline(
    formData.get("secondary_deadline"),
    "Second marker deadline",
  );
  const programmeIdRaw = String(formData.get("programme_id") ?? "").trim();
  const programmeId = programmeIdRaw ? Number(programmeIdRaw) : null;
  const mcqEnabled = formData.get("mcq_enabled") === "on";
  const isResit = formData.get("is_resit") === "on";
  const mcqWeightingRaw = String(formData.get("mcq_weighting") ?? "").trim();
  let mcqWeighting: number | null = null;
  if (mcqEnabled) {
    if (!/^\d+(\.\d{1,2})?$/.test(mcqWeightingRaw)) {
      throw new Error(
        "MCQ weighting must be a number 0-100 with up to 2 decimal places",
      );
    }
    mcqWeighting = Number(mcqWeightingRaw);
    if (mcqWeighting < 0 || mcqWeighting > 100) {
      throw new Error("MCQ weighting must be between 0 and 100");
    }
  }
  if (!programmeIdRaw || !Number.isFinite(programmeId)) {
    throw new Error("Programme is required");
  }
  if (!academicYear) {
    throw new Error("Academic year is required");
  }
  if (!name) throw new Error("Exam name is required");
  if (!moduleName) throw new Error("Module name is required");
  if (!code) throw new Error("Module code is required");
  if (!examDate) throw new Error("Exam date is required");
  if (!primaryDeadline) {
    throw new Error("First marker deadline is required");
  }
  if (!secondaryDeadline) {
    throw new Error("Second marker deadline is required");
  }
  // Marking deadlines must be on or after the exam sitting date.
  // ISO YYYY-MM-DD strings compare lexicographically the same way as
  // dates, so a straight string compare is safe.
  if (primaryDeadline < examDate) {
    throw new Error(
      "First marker deadline cannot be before the exam date",
    );
  }
  if (secondaryDeadline < examDate) {
    throw new Error(
      "Second marker deadline cannot be before the exam date",
    );
  }
  if (secondaryDeadline < primaryDeadline) {
    throw new Error(
      "Second marker deadline cannot be before the first marker deadline",
    );
  }

  const primaryEmail = parseEmail(formData.get("primary_email"));
  const primaryName = String(formData.get("primary_name") ?? "").trim();
  const secondaryEmail = parseEmail(formData.get("secondary_email"));
  const secondaryName = String(formData.get("secondary_name") ?? "").trim();
  if (!primaryName) throw new Error("First marker name is required");
  if (!secondaryName) throw new Error("Second marker name is required");

  if (primaryEmail === secondaryEmail) {
    throw new Error(
      "First and second markers must have different email addresses",
    );
  }

  const primary = await findOrCreateUser(primaryEmail, primaryName);
  const secondary = await findOrCreateUser(secondaryEmail, secondaryName);

  const row = await queryOne<{ id: number }>(
    `INSERT INTO exams
       (name, code, module_name, academic_year, primary_marker_id,
        secondary_marker_id, status, sampling_mode,
        primary_access_token, secondary_access_token,
        primary_deadline_date, secondary_deadline_date, programme_id,
        mcq_enabled, mcq_weighting, is_resit, exam_date)
     VALUES ($1, $2, $3, $4, $5, $6, 'setup', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
     RETURNING id`,
    [
      name,
      code,
      moduleName,
      academicYear,
      primary.id,
      secondary.id,
      samplingMode,
      randomToken(),
      randomToken(),
      primaryDeadline,
      secondaryDeadline,
      programmeId,
      mcqEnabled,
      mcqWeighting,
      isResit,
      examDate,
    ],
  );
  if (!row) throw new Error("Failed to create exam");

  redirect(`/admin/exams/${row.id}`);
}

export async function resetSeatsAction(examId: number) {
  await requireAdmin();
  const exam = await queryOne<Exam>(
    "SELECT status FROM exams WHERE id = $1",
    [examId],
  );
  if (!exam) throw new Error("Exam not found");
  if (exam.status !== "setup") {
    throw new Error(
      "Seat list can only be reset before first marking begins",
    );
  }
  await query("DELETE FROM submissions WHERE exam_id = $1", [examId]);
  revalidatePath(`/admin/exams/${examId}`);
}

export async function setMcqScoreAction(
  examId: number,
  submissionId: number,
  formData: FormData,
) {
  await requireAdmin();
  const raw = String(formData.get("mcq_score") ?? "").trim();
  if (raw !== "") {
    if (!/^\d+(\.\d{1,2})?$/.test(raw)) {
      throw new Error(
        "MCQ score must be a number between 0 and 100 with up to 2 decimal places",
      );
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      throw new Error("MCQ score must be between 0 and 100");
    }
  }
  await query(
    "UPDATE submissions SET mcq_score = $1 WHERE id = $2 AND exam_id = $3",
    [raw === "" ? null : raw, submissionId, examId],
  );
  revalidatePath(`/admin/exams/${examId}`);
}

export async function uploadMcqCsvAction(
  examId: number,
  formData: FormData,
): Promise<{ saved: number; skipped: string[] }> {
  await requireAdmin();
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) {
    throw new Error("No file uploaded");
  }
  const rows = await parseTabularFile(file);
  if (rows.length === 0) throw new Error("File is empty");

  const first = rows[0].map((s) => s.trim().toLowerCase());
  const hasHeader = first.some((c) => /cid|seat|mcq|score/i.test(c));
  let cidIdx = 0;
  let seatIdx = 1;
  let scoreIdx = 2;
  let start = 0;
  if (hasHeader) {
    start = 1;
    const findIdx = (patterns: RegExp[]) =>
      first.findIndex((c) => patterns.some((p) => p.test(c)));
    const c = findIdx([/^cid\b/i, /student.?id/i]);
    const s = findIdx([/^seat/i, /seat.?number/i]);
    const m = findIdx([/mcq/i, /score/i]);
    if (c >= 0) cidIdx = c;
    if (s >= 0) seatIdx = s;
    if (m >= 0) scoreIdx = m;
  }

  const subs = await query<{ id: number; seat_number: string; cid: string }>(
    "SELECT id, seat_number, cid FROM submissions WHERE exam_id = $1",
    [examId],
  );
  const bySeat = new Map(subs.map((r) => [r.seat_number, r]));
  const byCid = new Map(subs.map((r) => [r.cid, r]));

  const skipped: string[] = [];
  let saved = 0;
  for (let i = start; i < rows.length; i++) {
    const r = rows[i];
    const cid = (r[cidIdx] ?? "").trim();
    const seat = (r[seatIdx] ?? "").trim();
    const score = (r[scoreIdx] ?? "").trim();
    if (!cid && !seat) continue;
    const target = (cid && byCid.get(cid)) || (seat && bySeat.get(seat));
    if (!target) {
      skipped.push(`Row for ${cid || seat}: not in exam`);
      continue;
    }
    if (score !== "") {
      if (!/^\d+(\.\d{1,2})?$/.test(score)) {
        skipped.push(
          `Seat ${target.seat_number}: MCQ score "${score}" must be a number between 0 and 100 with up to 2 decimal places`,
        );
        continue;
      }
      const n = Number(score);
      if (!Number.isFinite(n) || n < 0 || n > 100) {
        skipped.push(
          `Seat ${target.seat_number}: MCQ score "${score}" must be between 0 and 100`,
        );
        continue;
      }
    }
    await query(
      "UPDATE submissions SET mcq_score = $1 WHERE id = $2",
      [score === "" ? null : score, target.id],
    );
    saved++;
  }
  revalidatePath(`/admin/exams/${examId}`);
  return { saved, skipped };
}

export async function updateMcqWeightingAction(
  examId: number,
  formData: FormData,
) {
  await requireAdmin();
  const raw = String(formData.get("mcq_weighting") ?? "").trim();
  if (raw === "") {
    await query(
      "UPDATE exams SET mcq_weighting = NULL WHERE id = $1",
      [examId],
    );
  } else {
    if (!/^\d+(\.\d{1,2})?$/.test(raw)) {
      throw new Error(
        "MCQ weighting must be a number 0-100 with up to 2 decimal places",
      );
    }
    const n = Number(raw);
    if (n < 0 || n > 100) {
      throw new Error("MCQ weighting must be between 0 and 100");
    }
    await query(
      "UPDATE exams SET mcq_weighting = $1 WHERE id = $2",
      [n, examId],
    );
  }
  revalidatePath(`/admin/exams/${examId}`);
}

// Admin grade override. Writes to whichever column matches the given
// field, appending an override note that identifies the acting admin.
export async function adminOverrideGradeAction(
  examId: number,
  submissionId: number,
  field: "grade" | "secondary_grade" | "final_grade" | "mcq_score",
  formData: FormData,
) {
  await requireAdmin();
  const { getActingAdmin } = await import("@/lib/actor");
  const acting = await getActingAdmin();
  const raw = String(formData.get("value") ?? "").trim();
  if (raw !== "") {
    if (!/^\d+(\.\d{1,2})?$/.test(raw)) {
      throw new Error(
        "Value must be a number between 0 and 100 with up to 2 decimal places",
      );
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      throw new Error("Value must be between 0 and 100");
    }
  }
  const value = raw === "" ? null : raw;
  const note = `Grade (${field}) was changed by Admin user ${
    acting?.name ?? "unknown"
  } on ${new Date().toISOString()}`;
  // Guard column name against injection.
  const allowed = new Set([
    "grade",
    "secondary_grade",
    "final_grade",
    "mcq_score",
  ]);
  if (!allowed.has(field)) throw new Error("Invalid field");
  await query(
    `UPDATE submissions
     SET ${field} = $1,
         override_note = COALESCE(override_note || E'\\n', '') || $2
     WHERE id = $3 AND exam_id = $4`,
    [value, note, submissionId, examId],
  );

  // When the admin is entering final grades in admin_check_required
  // or review, auto-flip the exam to complete as soon as every non-
  // absent seat has a final_grade set. Mirrors the completion the
  // first marker triggers from their own final-marking screen, so
  // the admin doesn't need to click a separate "mark complete" button.
  if (field === "final_grade") {
    const currentStatus = await queryOne<{ status: string }>(
      "SELECT status FROM exams WHERE id = $1",
      [examId],
    );
    if (
      currentStatus &&
      (currentStatus.status === "admin_check_required" ||
        currentStatus.status === "review")
    ) {
      const remaining = await queryOne<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM submissions
         WHERE exam_id = $1 AND absent = false AND final_grade IS NULL`,
        [examId],
      );
      if ((remaining?.n ?? 0) === 0) {
        await query("UPDATE exams SET status = 'complete' WHERE id = $1", [
          examId,
        ]);
        await notifyAdminsOfExamComplete(examId);
      }
    }
  }
  revalidatePath(`/admin/exams/${examId}`);
}

export async function toggleAbsentAction(
  examId: number,
  submissionId: number,
) {
  await requireAdmin();
  const exam = await queryOne<Exam>(
    "SELECT status FROM exams WHERE id = $1",
    [examId],
  );
  if (!exam) throw new Error("Exam not found");
  await query(
    `UPDATE submissions
     SET absent = NOT absent,
         -- If we're marking absent, wipe any grade / comment that leaked in.
         grade = CASE WHEN NOT absent THEN NULL ELSE grade END,
         graded_at = CASE WHEN NOT absent THEN NULL ELSE graded_at END,
         primary_comment = CASE WHEN NOT absent THEN NULL ELSE primary_comment END,
         secondary_grade = CASE WHEN NOT absent THEN NULL ELSE secondary_grade END,
         secondary_graded_at = CASE WHEN NOT absent THEN NULL ELSE secondary_graded_at END,
         secondary_comment = CASE WHEN NOT absent THEN NULL ELSE secondary_comment END,
         final_grade = CASE WHEN NOT absent THEN NULL ELSE final_grade END,
         final_comment = CASE WHEN NOT absent THEN NULL ELSE final_comment END,
         final_graded_at = CASE WHEN NOT absent THEN NULL ELSE final_graded_at END,
         in_sample = CASE WHEN NOT absent THEN false ELSE in_sample END
     WHERE id = $1 AND exam_id = $2`,
    [submissionId, examId],
  );
  revalidatePath(`/admin/exams/${examId}`);
}

export async function updatePrimaryDeadlineAction(
  examId: number,
  formData: FormData,
) {
  await requireAdmin();
  const deadline = parseFutureDeadline(
    formData.get("primary_deadline"),
    "First marker deadline",
  );
  const existing = await queryOne<{
    exam_date: string | null;
    secondary_deadline_date: string | null;
  }>(
    `SELECT exam_date::text              AS exam_date,
            secondary_deadline_date::text AS secondary_deadline_date
       FROM exams WHERE id = $1`,
    [examId],
  );
  if (deadline && existing?.exam_date && deadline < existing.exam_date) {
    throw new Error(
      "First marker deadline cannot be before the exam date",
    );
  }
  if (
    deadline &&
    existing?.secondary_deadline_date &&
    deadline > existing.secondary_deadline_date
  ) {
    throw new Error(
      "First marker deadline cannot be after the second marker deadline",
    );
  }
  // Also snap status out of overdue/late so the sweep can re-diagnose
  // against the new date. Other statuses are left alone.
  await query(
    `UPDATE exams
     SET primary_deadline_date = $1,
         primary_overdue_notified_at = NULL,
         primary_late_notified_at = NULL,
         status = CASE
           WHEN status IN ('first_marking_overdue', 'first_marking_late')
             THEN 'primary_marking'
           ELSE status
         END
     WHERE id = $2`,
    [deadline, examId],
  );
  revalidatePath(`/admin/exams/${examId}`);
}

export async function updateSecondaryDeadlineAction(
  examId: number,
  formData: FormData,
) {
  await requireAdmin();
  const deadline = parseFutureDeadline(
    formData.get("secondary_deadline"),
    "Second marker deadline",
  );
  const existing = await queryOne<{
    exam_date: string | null;
    primary_deadline_date: string | null;
  }>(
    `SELECT exam_date::text            AS exam_date,
            primary_deadline_date::text AS primary_deadline_date
       FROM exams WHERE id = $1`,
    [examId],
  );
  if (deadline && existing?.exam_date && deadline < existing.exam_date) {
    throw new Error(
      "Second marker deadline cannot be before the exam date",
    );
  }
  if (
    deadline &&
    existing?.primary_deadline_date &&
    deadline < existing.primary_deadline_date
  ) {
    throw new Error(
      "Second marker deadline cannot be before the first marker deadline",
    );
  }
  await query(
    `UPDATE exams
     SET secondary_deadline_date = $1,
         secondary_overdue_notified_at = NULL,
         secondary_late_notified_at = NULL,
         status = CASE
           WHEN status IN ('second_marking_overdue', 'second_marking_late')
             THEN 'secondary_marking'
           ELSE status
         END
     WHERE id = $2`,
    [deadline, examId],
  );
  revalidatePath(`/admin/exams/${examId}`);
}

// Admin-editable exam date. Unlike the marking deadlines, this one
// accepts past dates (an admin may be backfilling an exam that has
// already been sat).
export async function updateExamDateAction(
  examId: number,
  formData: FormData,
) {
  await requireAdmin();
  const examDate = parseDeadline(formData.get("exam_date"));
  if (!examDate) throw new Error("Exam date is required");
  const existing = await queryOne<{
    primary_deadline_date: string | null;
    secondary_deadline_date: string | null;
  }>(
    `SELECT primary_deadline_date::text  AS primary_deadline_date,
            secondary_deadline_date::text AS secondary_deadline_date
       FROM exams WHERE id = $1`,
    [examId],
  );
  if (
    existing?.primary_deadline_date &&
    examDate > existing.primary_deadline_date
  ) {
    throw new Error(
      "Exam date cannot be after the first marker deadline",
    );
  }
  if (
    existing?.secondary_deadline_date &&
    examDate > existing.secondary_deadline_date
  ) {
    throw new Error(
      "Exam date cannot be after the second marker deadline",
    );
  }
  await query(
    "UPDATE exams SET exam_date = $1 WHERE id = $2",
    [examDate, examId],
  );
  revalidatePath(`/admin/exams/${examId}`);
}

export async function reassignMarkerAction(
  examId: number,
  role: "primary" | "secondary",
  formData: FormData,
) {
  await requireAdmin();
  const email = parseEmail(formData.get("email"));
  const name = String(formData.get("name") ?? "").trim() || null;

  const exam = await queryOne<Exam>("SELECT * FROM exams WHERE id = $1", [
    examId,
  ]);
  if (!exam) throw new Error("Exam not found");

  const user = await findOrCreateUser(email, name);

  if (role === "primary" && user.id === exam.secondary_marker_id) {
    throw new Error("First and second markers must be different people");
  }
  if (role === "secondary" && user.id === exam.primary_marker_id) {
    throw new Error("First and second markers must be different people");
  }

  const column =
    role === "primary" ? "primary_marker_id" : "secondary_marker_id";
  await query(`UPDATE exams SET ${column} = $1 WHERE id = $2`, [
    user.id,
    examId,
  ]);

  revalidatePath(`/admin/exams/${examId}`);
}

export async function uploadSeatsAction(examId: number, formData: FormData) {
  await requireAdmin();
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) {
    throw new Error("No file uploaded");
  }
  const rows = await parseTabularFile(file);
  if (rows.length === 0) throw new Error("File is empty");

  // Header detection: look for known column names and remember their
  // position. Falls back to positional (seat, cid) if no header row.
  const first = rows[0].map((s) => s.trim().toLowerCase());
  const hasHeader = first.some((c) => /seat|cid|student/i.test(c));
  let seatIdx = 0;
  let cidIdx = 1;
  let start = 0;
  if (hasHeader) {
    start = 1;
    const findIdx = (patterns: RegExp[]) =>
      first.findIndex((c) => patterns.some((p) => p.test(c)));
    const s = findIdx([/^seat/i, /seat.?number/i, /seat.?no/i]);
    const c = findIdx([/^cid$/i, /^cid\b/i, /student.?id/i]);
    if (s >= 0) seatIdx = s;
    if (c >= 0) cidIdx = c;
  }

  const entries: { seat: string; cid: string }[] = [];
  for (let i = start; i < rows.length; i++) {
    const r = rows[i];
    const seat = (r[seatIdx] ?? "").trim();
    const cid = (r[cidIdx] ?? "").trim();
    if (!seat || !cid) continue;
    entries.push({ seat, cid });
  }
  if (entries.length === 0) throw new Error("No valid seat/CID rows found");

  // Reject the whole upload if the CSV repeats a seat number or a CID.
  const seenSeats = new Set<string>();
  const seenCids = new Set<string>();
  for (const { seat, cid } of entries) {
    if (seenSeats.has(seat) || seenCids.has(cid)) {
      throw new Error(
        "CSV upload rejected. CSV contains duplicate entries. All CIDs and seat numbers must be unique.",
      );
    }
    seenSeats.add(seat);
    seenCids.add(cid);
  }

  for (const { seat, cid } of entries) {
    await query(
      `INSERT INTO submissions (exam_id, seat_number, cid)
       VALUES ($1, $2, $3)
       ON CONFLICT (exam_id, seat_number)
       DO UPDATE SET cid = EXCLUDED.cid`,
      [examId, seat, cid],
    );
  }

  revalidatePath(`/admin/exams/${examId}`);
}

export async function addSeatAction(examId: number, formData: FormData) {
  await requireAdmin();
  const seat = String(formData.get("seat") ?? "").trim();
  const cid = String(formData.get("cid") ?? "").trim();
  if (!seat || !cid) {
    throw new Error("Both seat number and CID are required");
  }

  // Reject if either the seat_number or the CID is already used on
  // this exam. Every seat must map to exactly one CID and vice versa.
  const clash = await queryOne<{ seat_number: string; cid: string }>(
    `SELECT seat_number, cid FROM submissions
     WHERE exam_id = $1 AND (seat_number = $2 OR cid = $3)
     LIMIT 1`,
    [examId, seat, cid],
  );
  if (clash) {
    if (clash.seat_number === seat && clash.cid === cid) {
      throw new Error(`Seat ${seat} with CID ${cid} is already in this exam`);
    }
    if (clash.seat_number === seat) {
      throw new Error(
        `Seat ${seat} is already in this exam (currently linked to CID ${clash.cid})`,
      );
    }
    throw new Error(
      `CID ${cid} is already in this exam (currently on seat ${clash.seat_number})`,
    );
  }

  await query(
    `INSERT INTO submissions (exam_id, seat_number, cid) VALUES ($1, $2, $3)`,
    [examId, seat, cid],
  );

  revalidatePath(`/admin/exams/${examId}`);
}

export async function addSeatActionState(
  examId: number,
  _prev: SaveState,
  formData: FormData,
): Promise<SaveState> {
  await requireAdmin();
  try {
    await addSeatAction(examId, formData);
    return { ok: true, error: null };
  } catch (e) {
    return toErrorState(e);
  }
}

export async function deleteSeatAction(examId: number, submissionId: number) {
  await requireAdmin();
  await query("DELETE FROM submissions WHERE id = $1 AND exam_id = $2", [
    submissionId,
    examId,
  ]);
  revalidatePath(`/admin/exams/${examId}`);
}

export async function deleteExamAction(examId: number, formData: FormData) {
  await requireAdmin();
  const exam = await queryOne<Exam>("SELECT name FROM exams WHERE id = $1", [
    examId,
  ]);
  if (!exam) return;
  const typed = String(formData.get("confirm_name") ?? "").trim();
  if (typed !== exam.name) {
    throw new Error(
      `Type the exam name exactly to confirm deletion. Got "${typed}", expected "${exam.name}".`,
    );
  }
  await query("DELETE FROM exams WHERE id = $1", [examId]);
  redirect("/admin");
}

export async function startPrimaryMarkingAction(examId: number) {
  await requireAdmin();
  const exam = await queryOne<Exam>("SELECT * FROM exams WHERE id = $1", [
    examId,
  ]);
  if (!exam) throw new Error("Exam not found");
  if (exam.status !== "setup") {
    throw new Error("Marking has already started for this exam");
  }
  if (!exam.primary_marker_id) {
    throw new Error("First marker is not set");
  }

  const seats = await queryOne<{ n: number }>(
    "SELECT COUNT(*)::int AS n FROM submissions WHERE exam_id = $1",
    [examId],
  );
  if (!seats || seats.n === 0) {
    throw new Error("Upload seat numbers before starting marking");
  }

  // If MCQ is enabled, every non-absent student must have an MCQ score.
  if (exam.mcq_enabled) {
    const missing = await queryOne<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM submissions
       WHERE exam_id = $1 AND absent = false AND mcq_score IS NULL`,
      [examId],
    );
    if ((missing?.n ?? 0) > 0) {
      throw new Error(
        `MCQ is enabled: ${missing?.n} student(s) still need an MCQ score before first marking can start.`,
      );
    }
  }

  await query(
    "UPDATE exams SET status = 'primary_marking' WHERE id = $1",
    [examId],
  );

  // Stub email to the primary marker. Will go through real SMTP later.
  const marker = await queryOne<{ email: string; name: string | null }>(
    "SELECT email, name FROM users WHERE id = $1",
    [exam.primary_marker_id],
  );
  if (marker) {
    const origin = await getRequestOrigin();
    await recordEmail(
      await buildMarkerEmail({
        kind: "commence",
        markerName: marker.name,
        markerEmail: marker.email,
        examName: exam.name,
        examCode: exam.code,
        moduleName: exam.module_name,
        role: "primary",
        deadline: exam.primary_deadline_date,
        url: markerUrl(origin, exam.id, exam.primary_access_token),
        examId: exam.id,
      }),
    );
  }

  revalidatePath(`/admin/exams/${examId}`);
  // Redirect so the browser navigates to a fresh URL, scrolling to the
  // top and letting the page show a banner keyed off ?started=1.
  redirect(`/admin/exams/${examId}?started=1`);
}

export async function toggleInSampleAction(
  examId: number,
  submissionId: number,
) {
  await requireAdmin();
  const exam = await queryOne<Exam>("SELECT status FROM exams WHERE id = $1", [
    examId,
  ]);
  if (!exam) throw new Error("Exam not found");
  if (exam.status !== "first_marking_review") {
    throw new Error(
      "Sample can only be adjusted while awaiting admin review of first marking",
    );
  }
  await query(
    "UPDATE submissions SET in_sample = NOT in_sample WHERE id = $1 AND exam_id = $2",
    [submissionId, examId],
  );
  revalidatePath(`/admin/exams/${examId}`);
}

export async function startSecondaryMarkingAction(examId: number) {
  await requireAdmin();
  const exam = await queryOne<Exam>("SELECT * FROM exams WHERE id = $1", [
    examId,
  ]);
  if (!exam) throw new Error("Exam not found");
  if (exam.status !== "first_marking_review") {
    throw new Error("Exam is not awaiting admin review");
  }
  const secondaryDeadline = exam.secondary_deadline_date;
  if (!secondaryDeadline) {
    throw new Error(
      "Set a deadline for the second marker before starting second marking",
    );
  }
  if (exam.exam_date && secondaryDeadline < exam.exam_date) {
    throw new Error(
      "Second marker deadline cannot be before the exam date",
    );
  }
  if (
    exam.primary_deadline_date &&
    secondaryDeadline < exam.primary_deadline_date
  ) {
    throw new Error(
      "Second marker deadline cannot be before the first marker deadline",
    );
  }
  const sample = await queryOne<{ n: number }>(
    "SELECT COUNT(*)::int AS n FROM submissions WHERE exam_id = $1 AND in_sample = true",
    [examId],
  );
  if (!sample || sample.n === 0) {
    throw new Error("Add at least one seat to the second-marking sample");
  }
  await query(
    `UPDATE exams
     SET status = 'secondary_marking',
         secondary_deadline_date = $1,
         secondary_overdue_notified_at = NULL,
         secondary_late_notified_at = NULL
     WHERE id = $2`,
    [secondaryDeadline, examId],
  );

  // Stub email to the second marker.
  if (exam.secondary_marker_id) {
    const marker = await queryOne<{ email: string; name: string | null }>(
      "SELECT email, name FROM users WHERE id = $1",
      [exam.secondary_marker_id],
    );
    if (marker) {
      const origin = await getRequestOrigin();
      await recordEmail(
        await buildMarkerEmail({
          kind: "commence",
          markerName: marker.name,
          markerEmail: marker.email,
          examName: exam.name,
          examCode: exam.code,
          moduleName: exam.module_name,
          role: "secondary",
          deadline: secondaryDeadline,
          // secondaryDeadline is now a 'YYYY-MM-DD' string
          url: markerUrl(origin, exam.id, exam.secondary_access_token),
          examId: exam.id,
        }),
      );
    }
  }

  revalidatePath(`/admin/exams/${examId}`);
}

export async function regenerateMarkerTokenAction(
  examId: number,
  role: "primary" | "secondary",
) {
  await requireAdmin();
  const column =
    role === "primary" ? "primary_access_token" : "secondary_access_token";
  await query(`UPDATE exams SET ${column} = $1 WHERE id = $2`, [
    randomToken(),
    examId,
  ]);
  revalidatePath(`/admin/exams/${examId}`);
}

// State-returning wrappers used by client components with useActionState.
// They convert a thrown Error into { ok:false, error } so the caller can
// render the message inline instead of crashing the page.

export async function adminOverrideGradeActionState(
  examId: number,
  submissionId: number,
  field: "grade" | "secondary_grade" | "final_grade" | "mcq_score",
  _prev: SaveState,
  formData: FormData,
): Promise<SaveState> {
  await requireAdmin();
  try {
    await adminOverrideGradeAction(examId, submissionId, field, formData);
    return { ok: true, error: null };
  } catch (e) {
    return toErrorState(e);
  }
}

export async function setMcqScoreActionState(
  examId: number,
  submissionId: number,
  _prev: SaveState,
  formData: FormData,
): Promise<SaveState> {
  await requireAdmin();
  try {
    await setMcqScoreAction(examId, submissionId, formData);
    return { ok: true, error: null };
  } catch (e) {
    return toErrorState(e);
  }
}

export async function uploadSeatsActionState(
  examId: number,
  _prev: SaveState,
  formData: FormData,
): Promise<SaveState> {
  await requireAdmin();
  try {
    await uploadSeatsAction(examId, formData);
    return { ok: true, error: null };
  } catch (e) {
    return toErrorState(e);
  }
}

export async function updatePrimaryDeadlineActionState(
  examId: number,
  _prev: SaveState,
  formData: FormData,
): Promise<SaveState> {
  await requireAdmin();
  try {
    await updatePrimaryDeadlineAction(examId, formData);
    return { ok: true, error: null };
  } catch (e) {
    return toErrorState(e);
  }
}

export async function updateSecondaryDeadlineActionState(
  examId: number,
  _prev: SaveState,
  formData: FormData,
): Promise<SaveState> {
  await requireAdmin();
  try {
    await updateSecondaryDeadlineAction(examId, formData);
    return { ok: true, error: null };
  } catch (e) {
    return toErrorState(e);
  }
}

export async function updateExamDateActionState(
  examId: number,
  _prev: SaveState,
  formData: FormData,
): Promise<SaveState> {
  await requireAdmin();
  try {
    await updateExamDateAction(examId, formData);
    return { ok: true, error: null };
  } catch (e) {
    return toErrorState(e);
  }
}

// createExamAction ends in a redirect() to the new exam page, which
// throws a NEXT_REDIRECT sentinel Next.js catches. We must let that
// propagate through the state wrapper — any OTHER throw is a real
// validation failure and turns into an inline SaveState.error.
function isNextControlFlow(e: unknown): boolean {
  if (!e || typeof e !== "object" || !("digest" in e)) return false;
  const digest = (e as { digest: unknown }).digest;
  return (
    typeof digest === "string" &&
    (digest.startsWith("NEXT_REDIRECT") || digest === "NEXT_NOT_FOUND")
  );
}

export async function createExamActionState(
  _prev: SaveState,
  formData: FormData,
): Promise<SaveState> {
  try {
    await createExamAction(formData);
    // Unreachable — createExamAction always redirects on success.
    return { ok: true, error: null };
  } catch (e) {
    if (isNextControlFlow(e)) throw e;
    return toErrorState(e);
  }
}

// Admin choosing NOT to hand-adjust an admin_check_required exam
// themselves: hand it back to the first marker for the usual
// discrepancy-resolution flow, and send the discrepancy email that
// would ordinarily fire at the review-status transition.
export async function deferAdminCheckToFirstMarkerAction(examId: number) {
  await requireAdmin();
  const exam = await queryOne<Exam>("SELECT * FROM exams WHERE id = $1", [
    examId,
  ]);
  if (!exam) throw new Error("Exam not found");
  if (exam.status !== "admin_check_required") {
    throw new Error("Exam is not awaiting admin check");
  }
  await query("UPDATE exams SET status = 'review' WHERE id = $1", [examId]);

  // Recompute the counts the same way the second-marker submit did,
  // so the email carries the right N / M when it lands.
  const counts = await queryOne<{ total: number; differed: number }>(
    `SELECT
       COUNT(*) FILTER (
         WHERE in_sample = true AND absent = false
           AND grade IS NOT NULL AND secondary_grade IS NOT NULL
       )::int AS total,
       COUNT(*) FILTER (
         WHERE in_sample = true AND absent = false
           AND grade IS NOT NULL AND secondary_grade IS NOT NULL
           AND grade <> secondary_grade
       )::int AS differed
     FROM submissions WHERE exam_id = $1`,
    [examId],
  );
  await notifyFirstMarkerOfDiscrepancies({
    examId,
    differed: counts?.differed ?? 0,
    total: counts?.total ?? 0,
  });
  revalidatePath(`/admin/exams/${examId}`);
}

// Backfill helper for the first_marking_review_admins notification --
// used once for exams whose first marker submitted BEFORE the email
// was wired up (e.g. the first live-use exam, id 11). Fires the normal
// fanout so the current template wording is used and the email log
// gets a proper audit row.
export async function sendFirstMarkingReviewEmailAction(examId: number) {
  await requireAdmin();
  const exam = await queryOne<Exam>(
    "SELECT status FROM exams WHERE id = $1",
    [examId],
  );
  if (!exam) throw new Error("Exam not found");
  // Only sensible for exams that have at least reached the review phase.
  const okStatuses = [
    "first_marking_review",
    "secondary_marking",
    "second_marking_overdue",
    "second_marking_late",
    "admin_check_required",
    "review",
    "complete",
  ];
  if (!okStatuses.includes(exam.status)) {
    throw new Error(
      `Exam status is ${exam.status}; first marking has not completed yet.`,
    );
  }
  await notifyAdminsOfFirstMarkingReview(examId);
  revalidatePath(`/admin/exams/${examId}`);
}

// Update the non-marker, non-deadline properties of an exam. Gated on
// setup status: once the admin has clicked Start first marking, the
// exam's identity and sampling behaviour are locked in. Editable at
// any status via other actions: marker reassignment, deadlines, exam
// date, MCQ weighting -- these have their own dedicated flows.
export async function updateExamDetailsAction(
  examId: number,
  formData: FormData,
) {
  await requireAdmin();
  const exam = await queryOne<Exam>(
    "SELECT status FROM exams WHERE id = $1",
    [examId],
  );
  if (!exam) throw new Error("Exam not found");
  if (exam.status !== "setup") {
    throw new Error(
      "Exam details can only be edited before marking starts.",
    );
  }

  const name = String(formData.get("name") ?? "").trim();
  const code = String(formData.get("code") ?? "").trim();
  const moduleName = String(formData.get("module_name") ?? "").trim();
  const academicYearRaw =
    String(formData.get("academic_year") ?? "").trim() || null;
  const academicYear =
    academicYearRaw && /^\d{2}\/\d{2}$/.test(academicYearRaw)
      ? academicYearRaw
      : null;
  const samplingMode = parseSamplingMode(formData.get("sampling_mode"));
  const programmeIdRaw = String(formData.get("programme_id") ?? "").trim();
  const programmeId = programmeIdRaw ? Number(programmeIdRaw) : null;
  const mcqEnabled = formData.get("mcq_enabled") === "on";
  const isResit = formData.get("is_resit") === "on";
  const mcqWeightingRaw = String(formData.get("mcq_weighting") ?? "").trim();

  if (!name) throw new Error("Exam name is required");
  if (!moduleName) throw new Error("Module name is required");
  if (!code) throw new Error("Module code is required");
  if (!programmeIdRaw || !Number.isFinite(programmeId)) {
    throw new Error("Programme is required");
  }
  if (!academicYear) {
    throw new Error("Academic year is required (format YY/YY, e.g. 26/27)");
  }

  let mcqWeighting: number | null = null;
  if (mcqEnabled) {
    if (!/^\d+(\.\d{1,2})?$/.test(mcqWeightingRaw)) {
      throw new Error(
        "MCQ weighting must be a number 0-100 with up to 2 decimal places",
      );
    }
    mcqWeighting = Number(mcqWeightingRaw);
    if (mcqWeighting < 0 || mcqWeighting > 100) {
      throw new Error("MCQ weighting must be between 0 and 100");
    }
  }

  await query(
    `UPDATE exams
     SET name = $1,
         code = $2,
         module_name = $3,
         academic_year = $4,
         programme_id = $5,
         sampling_mode = $6,
         is_resit = $7,
         mcq_enabled = $8,
         mcq_weighting = $9
     WHERE id = $10`,
    [
      name,
      code,
      moduleName,
      academicYear,
      programmeId,
      samplingMode,
      isResit,
      mcqEnabled,
      mcqWeighting,
      examId,
    ],
  );
  revalidatePath(`/admin/exams/${examId}`);
}

export async function updateExamDetailsActionState(
  examId: number,
  _prev: SaveState,
  formData: FormData,
): Promise<SaveState> {
  try {
    await updateExamDetailsAction(examId, formData);
    return { ok: true, error: null };
  } catch (e) {
    return toErrorState(e);
  }
}
