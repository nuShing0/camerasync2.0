// Recording session REST routes.
//
// Creates and manages recording sessions, delegating the live websocket
// channel work to ../middleware/websocket.js. Mounted at /api/recordings
// (see ../index.js).

import crypto from "node:crypto";
import path from "node:path";
import archiver from "archiver";
import { Router } from "express";
import { pool } from "../db/pool.js";
import { storage } from "../storage/index.js";
import { fileUrl } from "../storage/cdn.js";
import { requireAuth } from "../middleware/requireAuth.js";
import {
  ROLE_RANK,
  atLeast,
  getGroupIdFromSessionId,
  getSessionRole,
  sessionVisibleSql,
} from "../middleware/groupRole.js";
import {
  createRecordingSession,
  getRecordingSession,
  startSessionRecording,
  stopSessionRecording,
  closeSessionSocket,
  leaveSessionRoom,
} from "../sockets/websocket.js";
import { deleteRecordingFiles, storedFileIds } from "./file.js";
import { EVENTS } from "../sockets/events.js";
import { ensureRecordingNumber, isRecordingDeleted } from "../recordings/numbering.js";
import { START_OFFSET_UPSERT_SQL, startClock, startOffsetMs } from "../recordings/startOffset.js";
import { STAGES, progressFor, reportProgress } from "../recordings/uploadProgress.js";
import { startOffsetFromBeep, startOffsetFromEndBeep } from "../recordings/syncBeep.js";

export const recordingsRouter = Router();
const SOCKET_STATUSES = new Set(['recording', 'stopped']);
const SESSION_ID_CHARACTERS = "abcdefghijklmnopqrstuvwxyz0123456789";
const SESSION_ID_PATTERN = /^[a-z0-9]{6}$/;

// Count this account's uploaded videos across all groups.
recordingsRouter.get("/my-video-count", requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT COUNT(*) AS count FROM recording_session_videos
       WHERE user_id = $1 AND file_id IS NOT NULL`,
      [req.user.id]
    );
    res.json({ count: Number(rows[0].count) });
  } catch (err) {
    next(err);
  }
});

// makes a random six character session id
function createSessionId() {
  return Array.from(
    { length: 6 },
    () => SESSION_ID_CHARACTERS[crypto.randomInt(SESSION_ID_CHARACTERS.length)]
  ).join("");
}

// shapes session rows for the frontend
function publicSession(row) {
  return {
    id: row.id,
    groupId: row.group_id,
    name: row.name,
    scheduledAt: row.scheduled_at,
    createdAt: row.created_at,
    createdBy: Number(row.created_by),
    status: row.status,
    memberCount: row.member_count == null ? null : Number(row.member_count),
    // Angles (one per phone per take) across the session, and the takes.
    totalRecordings: row.total_recordings == null ? null : Number(row.total_recordings),
    recordingCount: row.recording_count == null ? null : Number(row.recording_count),
    activeMemberCount: Number(row.active_member_count ?? 0),
    // Who's in the session now, earliest first, for Home's live card.
    activeMemberNames: row.active_member_names ?? [],
    isJoined: Boolean(row.is_joined),
    // A still from the session's first take, for the session lists.
    thumbnailUrl: row.thumbnail_file_id ? fileUrl(row.thumbnail_file_id) : null,
  };
}

// lists sessions visible to the current user's groups
recordingsRouter.get("/sessions", requireAuth, async (req, res, next) => {
  try {
    await pool.query(
      `UPDATE recording_sessions rs
          SET status = 'active'
        WHERE rs.status = 'scheduled'
          AND EXISTS (
            SELECT 1
              FROM recording_session_members rsm
             WHERE rsm.session_id = rs.id
          )`
    );

    await pool.query(
      `UPDATE recording_sessions rs
          SET status = 'complete'
        WHERE rs.status = 'scheduled'
          AND rs.scheduled_at + INTERVAL '15 minutes' < NOW()
          AND NOT EXISTS (
            SELECT 1
              FROM recording_session_members rsm
             WHERE rsm.session_id = rs.id
          )`
    );

    const { rows } = await pool.query(
      `SELECT rs.id, rs.group_id, rs.name, rs.scheduled_at,
              rs.created_at, rs.created_by, rs.status,
              CASE WHEN rs.counts_tracked THEN
                (SELECT COUNT(*) FROM recording_session_participants p
                  WHERE p.session_id = rs.id) END AS member_count,
              CASE WHEN rs.counts_tracked THEN
                (SELECT COUNT(*) FROM recording_session_videos v
                  WHERE v.session_id = rs.id) END AS total_recordings,
              CASE WHEN rs.counts_tracked THEN
                (SELECT COUNT(DISTINCT v.started_at_ms) FROM recording_session_videos v
                  WHERE v.session_id = rs.id) END AS recording_count,
              (
                SELECT COUNT(*)
                  FROM recording_session_members rsm
                 WHERE rsm.session_id = rs.id
              ) AS active_member_count,
              (
                SELECT ARRAY_AGG(COALESCE(u.display_name, SPLIT_PART(u.email, '@', 1))
                                 ORDER BY rsm.joined_at)
                  FROM recording_session_members rsm
                  JOIN users u ON u.user_id = rsm.user_id
                 WHERE rsm.session_id = rs.id
              ) AS active_member_names,
              EXISTS (
                SELECT 1
                  FROM recording_session_members rsm
                 WHERE rsm.session_id = rs.id
                   AND rsm.user_id = $1
              ) AS is_joined,
              (SELECT v.thumbnail_file_id FROM recording_session_videos v
                WHERE v.session_id = rs.id AND v.thumbnail_file_id IS NOT NULL
                ORDER BY v.started_at_ms, v.user_id LIMIT 1) AS thumbnail_file_id
        FROM recording_sessions rs
        WHERE ${sessionVisibleSql("rs", "$1")}
        ORDER BY
          rs.status <> 'active',
          rs.scheduled_at < NOW(),
          CASE
            WHEN rs.scheduled_at >= NOW() THEN rs.scheduled_at
          END,
          CASE
            WHEN rs.scheduled_at < NOW() THEN rs.scheduled_at
          END DESC,
          rs.created_at`,
      [req.user.id]
    );

    res.json({ sessions: rows.map(publicSession) });
  } catch (err) {
    next(err);
  }
});

// Admins and the group owner can delete a completed session and its videos.
recordingsRouter.delete("/sessions/:id", requireAuth, async (req, res, next) => {
  let client;
  try {
    const role = await getSessionRole(req.params.id, req.user.id);
    client = await pool.connect();
    await client.query("BEGIN");
    const { rows } = await client.query(
      "SELECT status FROM recording_sessions WHERE id = $1 FOR UPDATE",
      [req.params.id]
    );
    if (rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Session not found." });
    }
    if (!atLeast(role, "admin")) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "Only group admins can delete sessions." });
    }
    if (rows[0].status !== "complete") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "End this session before deleting it." });
    }
    const { rows: videos } = await client.query(
      `SELECT file_id, preview_file_id, thumbnail_file_id, scrub FROM recording_session_videos
        WHERE session_id = $1 FOR UPDATE`,
      [req.params.id]
    );
    await deleteRecordingFiles(storedFileIds(videos));
    await client.query("DELETE FROM recording_sessions WHERE id = $1", [req.params.id]);
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (err) {
    if (client) await client.query("ROLLBACK");
    next(err);
  } finally {
    client?.release();
  }
});

// Admins and the group owner can delete one recording (every angle of it,
// with its comments), live session or not, unless it's being recorded now.
// Its number stays taken and marked deleted, so the other recordings keep
// theirs and a phone still uploading it is turned away.
recordingsRouter.delete("/sessions/:id/recordings/:startedAt", requireAuth, async (req, res, next) => {
  const startedAt = Number(req.params.startedAt);
  if (!SESSION_ID_PATTERN.test(req.params.id) || !Number.isSafeInteger(startedAt) || startedAt <= 0) {
    return res.status(400).json({ error: "Invalid recording." });
  }
  let client;
  try {
    const role = await getSessionRole(req.params.id, req.user.id);
    if (!atLeast(role, "admin")) {
      return res.status(403).json({ error: "Only group admins can delete recordings." });
    }
    const active = await getRecordingSession(req.params.id).catch(() => null);
    if (Number(active?.recording?.startAtEpochMs) === startedAt) {
      return res.status(409).json({ error: "Stop this recording before deleting it." });
    }
    client = await pool.connect();
    await client.query("BEGIN");
    const { rows: videos } = await client.query(
      `SELECT file_id, preview_file_id, thumbnail_file_id, scrub FROM recording_session_videos
        WHERE session_id = $1 AND started_at_ms = $2 FOR UPDATE`,
      [req.params.id, startedAt]
    );
    const { rowCount: known } = await client.query(
      `UPDATE session_recordings SET deleted_at = NOW()
        WHERE session_id = $1 AND started_at_ms = $2`,
      [req.params.id, startedAt]
    );
    if (videos.length === 0 && known === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Recording not found." });
    }
    await client.query(
      "DELETE FROM recording_session_videos WHERE session_id = $1 AND started_at_ms = $2",
      [req.params.id, startedAt]
    );
    await client.query(
      "DELETE FROM session_notes WHERE session_id = $1 AND started_at_ms = $2",
      [req.params.id, startedAt]
    );
    await client.query("COMMIT");
    // The rows are gone first, so nothing points at a missing file.
    await deleteRecordingFiles(storedFileIds(videos)).catch((err) =>
      console.error("Could not delete a recording's files:", err));
    res.json({ ok: true });
  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    next(err);
  } finally {
    client?.release();
  }
});

// How much later a camera really started than its take's startedAt, which
// players shift the angle by, and what that comes from.
//
// First choice is the moment the device's camera captured its first frame
// ('clock'): it lines up the pictures, which is what a coach compares. The
// beeps line up each device's sound, and every device keeps its picture a
// different distance from its sound: on 2026-10-22's light-switch test the
// beep left a Galaxy, an iPhone and Chrome 3-6 frames apart, the first-frame
// time 1-1.5 frames. The beep (start, else end) is the fallback for devices
// that don't report a first frame (Firefox, Safari, older app versions) and
// the check on those that do; then the time the device reported, else
// nothing. Both are returned on their own too, to compare.
function videoStartOffset(row, startedAt) {
  const clock = row.start_offset_source === "frame" && row.start_offset_ms != null
    ? Number(row.start_offset_ms)
    : null;
  const beep = beepOffset(row, startedAt);
  return {
    ...syncOffset(row, clock, beep),
    ...(clock != null ? { clockStartOffsetMs: clock } : {}),
    ...(beep != null ? { beepStartOffsetMs: beep } : {}),
  };
}

// Further apart than this, a first-frame time and the beep can't both be
// right (the phone's clock jumped, or synced badly on a poor connection), and
// the beep, which is measured in the video itself, is trusted.
export const CLOCK_BEEP_MAX_DISAGREEMENT_MS = 500;

function beepOffset(row, startedAt) {
  if (row.beep_at_ms != null) return startOffsetFromBeep(Number(row.beep_at_ms));
  if (row.end_beep_at_ms != null && row.end_beep_epoch_ms != null) {
    return startOffsetFromEndBeep(
      Number(row.end_beep_at_ms), Number(row.end_beep_epoch_ms), startedAt);
  }
  return null;
}

function syncOffset(row, clock, beep) {
  if (clock != null &&
      (beep == null || Math.abs(clock - beep) <= CLOCK_BEEP_MAX_DISAGREEMENT_MS)) {
    return { startOffsetMs: clock, syncedBy: "clock" };
  }
  if (beep != null) return { startOffsetMs: beep, syncedBy: "beep" };
  if (row.start_offset_ms != null) {
    return { startOffsetMs: Number(row.start_offset_ms), syncedBy: "device" };
  }
  return { startOffsetMs: null, syncedBy: null };
}

// Load the session's recordings for members of its group.
recordingsRouter.get("/sessions/:id/videos", requireAuth, async (req, res, next) => {
  try {
    const { rows: sessions } = await pool.query(
      `SELECT rs.id, rs.name FROM recording_sessions rs
       WHERE rs.id = $1 AND ${sessionVisibleSql("rs", "$2")}`,
      [req.params.id, req.user.id]
    );
    if (sessions.length === 0) {
      return res.status(404).json({ error: "Session not found." });
    }
    const { rows } = await pool.query(
      `SELECT v.started_at_ms, v.user_id, v.file_id, v.preview_file_id, v.scrub, v.start_offset_ms,
              v.start_offset_source,
              v.beep_at_ms, v.end_beep_at_ms, sr.end_beep_epoch_ms,
              u.display_name, sr.recording_number
       FROM recording_session_videos v JOIN users u ON u.user_id = v.user_id
       LEFT JOIN session_recordings sr
         ON sr.session_id = v.session_id AND sr.started_at_ms = v.started_at_ms
       WHERE v.session_id = $1 ORDER BY v.started_at_ms, v.user_id`,
      [req.params.id]
    );
    // Each recording carries its persisted number; clients build the display
    // name "YY-MM-DD HH:MM:SS - Recording 001" from startedAt and number in
    // the viewer's local time.
    const recordings = [];
    for (const row of rows) {
      const startedAt = Number(row.started_at_ms);
      let recording = recordings[recordings.length - 1];
      if (!recording || recording.startedAt !== startedAt) {
        recording = {
          startedAt,
          number: row.recording_number == null
            ? recordings.length + 1
            : Number(row.recording_number),
          videos: [],
        };
        recordings.push(recording);
      }
      recording.videos.push({
        userId: Number(row.user_id),
        name: row.display_name || "Unnamed member",
        // The full video; until it arrives, the phone's preview stands in
        // (previewOnly), so a take can be watched while it uploads.
        url: row.file_id
          ? fileUrl(row.file_id)
          : row.preview_file_id ? fileUrl(row.preview_file_id) : null,
        previewOnly: !row.file_id && Boolean(row.preview_file_id),
        // A smaller copy for when the angle is shown small; null until it's
        // made (see ../recordings/previews.js).
        previewUrl: row.preview_file_id ? fileUrl(row.preview_file_id) : null,
        // Stills shown while the seek bar is dragged; null until they're made
        // (see ../recordings/scrubFrames.js).
        scrub: row.file_id && row.scrub
          ? { ...row.scrub, sheets: row.scrub.sheets.map((id) => fileUrl(id)) }
          : null,
        ...videoStartOffset(row, startedAt),
        // How far along its upload is, while the full video isn't in yet.
        upload: row.file_id ? null : progressFor(req.params.id, startedAt, Number(row.user_id)),
      });
    }
    // Admins (and the owner) can delete a recording (see below).
    const canDelete = atLeast(await getSessionRole(req.params.id, req.user.id), "admin");
    res.json({ session: sessions[0], recordings, canDelete });
  } catch (err) {
    next(err);
  }
});

// The uploading device's progress on one angle, every few seconds: the
// preview, then the full video (see ../recordings/uploadProgress.js).
recordingsRouter.post("/sessions/:id/upload-progress", requireAuth, async (req, res, next) => {
  const startedAt = req.body?.startedAt;
  const stage = req.body?.stage;
  const fraction = Number(req.body?.fraction);
  if (!SESSION_ID_PATTERN.test(req.params.id) ||
      !Number.isSafeInteger(startedAt) || startedAt <= 0 ||
      !STAGES.has(stage) || !Number.isFinite(fraction)) {
    return res.status(400).json({ error: "Invalid upload progress." });
  }
  try {
    const { rows } = await pool.query(
      `SELECT 1 FROM recording_session_participants
        WHERE session_id = $1 AND user_id = $2`,
      [req.params.id, req.user.id]
    );
    if (rows.length === 0) {
      return res.status(403).json({ error: "You did not join this session." });
    }
    // Not for a recording that's been deleted.
    if (!(await isRecordingDeleted(req.params.id, startedAt))) {
      reportProgress(req.params.id, startedAt, Number(req.user.id), stage, fraction);
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// Count each finished local video once, including when a save is retried.
recordingsRouter.post("/sessions/:id/videos", requireAuth, async (req, res, next) => {
  const startedAt = req.body?.startedAt;
  if (!SESSION_ID_PATTERN.test(req.params.id) ||
      !Number.isSafeInteger(startedAt) || startedAt <= 0 || startedAt > Date.now()) {
    return res.status(400).json({ error: "Invalid recording details." });
  }
  try {
    const participant = await pool.query(
      `SELECT 1 FROM recording_session_participants
        WHERE session_id = $1 AND user_id = $2`,
      [req.params.id, req.user.id]
    );
    if (participant.rows.length === 0) {
      return res.status(403).json({ error: "You did not join this session." });
    }
    // Covers participants demoted to viewer after they joined.
    if (!atLeast(await getSessionRole(req.params.id, req.user.id), "member")) {
      return res.status(403).json({ error: "Viewers can't save recordings." });
    }
    if (await isRecordingDeleted(req.params.id, startedAt)) {
      return res.status(410).json({ error: "This recording was deleted." });
    }
    const number = await ensureRecordingNumber(req.params.id, startedAt);
    await pool.query(
      `INSERT INTO recording_session_videos
         (session_id, user_id, started_at_ms, start_offset_ms, start_offset_source)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (session_id, user_id, started_at_ms) DO UPDATE
         SET ${START_OFFSET_UPSERT_SQL}`,
      [req.params.id, req.user.id, startedAt,
        startOffsetMs(req.body?.actualStartedAt, startedAt), startClock(req.body?.startClock)]
    );
    res.json({ ok: true, recording: { startedAt, number } });
  } catch (err) {
    next(err);
  }
});

// Everything a session recorded, as one zip to keep on a computer, phone or
// USB stick: a folder per recording ("Recording 001") with each member's
// angle named after them. Stored, not compressed: video is already
// compressed, so the zip starts streaming at once and costs no CPU.
recordingsRouter.get("/sessions/:id/download", requireAuth, async (req, res, next) => {
  let archive;
  try {
    const { rows: sessions } = await pool.query(
      `SELECT rs.id, rs.name, rs.scheduled_at FROM recording_sessions rs
       WHERE rs.id = $1 AND ${sessionVisibleSql("rs", "$2")}`,
      [req.params.id, req.user.id]
    );
    if (sessions.length === 0) {
      return res.status(404).json({ error: "Session not found." });
    }
    const { rows: videos } = await pool.query(
      `SELECT v.file_id, v.started_at_ms, u.display_name, sr.recording_number
         FROM recording_session_videos v
         JOIN users u ON u.user_id = v.user_id
         LEFT JOIN session_recordings sr
           ON sr.session_id = v.session_id AND sr.started_at_ms = v.started_at_ms
        WHERE v.session_id = $1 AND v.file_id IS NOT NULL
        ORDER BY v.started_at_ms, u.display_name`,
      [req.params.id]
    );
    if (videos.length === 0) {
      return res.status(404).json({ error: "No videos have been uploaded for this session." });
    }

    const session = sessions[0];
    const day = new Date(session.scheduled_at).toISOString().slice(0, 10);
    const zipName = `${safeName(session.name) || "Session"} ${day}.zip`;
    res.set({
      "Content-Type": "application/zip",
      "Content-Disposition":
        `attachment; filename="${zipName.replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(zipName)}`,
    });

    archive = archiver("zip", { store: true });
    archive.on("warning", () => {});
    archive.on("error", (err) => {
      console.error("Session download failed:", err);
      res.destroy(err);
    });
    // Stop reading files if the person cancels the download.
    res.on("close", () => {
      if (!res.writableFinished) archive.abort();
    });
    archive.pipe(res);

    // One file at a time, so a long session doesn't open every video at once.
    const takes = new Map();
    const used = new Set();
    for (const video of videos) {
      const startedAt = Number(video.started_at_ms);
      if (!takes.has(startedAt)) takes.set(startedAt, video.recording_number ?? takes.size + 1);
      const folder = `Recording ${String(takes.get(startedAt)).padStart(3, "0")}`;
      let name = `${folder}/${safeName(video.display_name) || "Member"}${path.extname(video.file_id)}`;
      for (let n = 2; used.has(name); n += 1) {
        name = `${folder}/${safeName(video.display_name) || "Member"} (${n})${path.extname(video.file_id)}`;
      }
      used.add(name);

      const stream = await storage.open(video.file_id);
      const added = new Promise((resolve) => archive.once("entry", resolve));
      archive.append(stream, { name, date: new Date(startedAt) });
      await added;
    }
    await archive.finalize();
  } catch (err) {
    if (archive) {
      archive.abort();
      if (res.headersSent) return res.destroy(err);
    }
    next(err);
  }
});

// Letters, numbers, spaces and a little punctuation, for names inside a zip.
function safeName(value) {
  return String(value ?? "")
    .replace(/[^\p{L}\p{N} ._()-]+/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

// --- Session notes -------------------------------------------------------
//
// Rank comes from the shared group-role ladder (viewer < member < admin <
// owner). You may always delete your own note; otherwise you need a strictly
// higher rank than its author, so an admin cannot delete another admin's
// note and a member can only delete their own.

// The group owner is stored on groups.owner_id, so a note's author only
// counts as "owner" when their id matches it.
function noteAuthorRole(row) {
  // Without a group, whoever started the session owns it.
  const owner = row.group_id == null ? row.created_by : row.owner_id;
  return Number(owner) === Number(row.user_id)
    ? "owner"
    : row.role || "member";
}

function canDeleteNote(row, viewerId, viewerRole) {
  if (Number(row.user_id) === Number(viewerId)) return true;
  return (ROLE_RANK[viewerRole] ?? 0) > (ROLE_RANK[noteAuthorRole(row)] ?? 0);
}

// shapes note rows for the frontend
function publicNote(row, viewerId, viewerRole) {
  return {
    id: Number(row.note_id),
    body: row.body,
    videoTimeMs: Number(row.video_time_ms),
    author: row.display_name || "Unnamed member",
    canDelete: canDeleteNote(row, viewerId, viewerRole),
    taggedUsers: row.tagged_users,
  };
}

// lists one recording's notes for members of the session's group
recordingsRouter.get("/sessions/:id/notes", requireAuth, async (req, res, next) => {
  const startedAt = Number(req.query.startedAt);
  if (!Number.isSafeInteger(startedAt) || startedAt <= 0) {
    return res.status(400).json({ error: "Invalid recording." });
  }
  try {
    const role = await getSessionRole(req.params.id, req.user.id);
    if (!role) {
      return res.status(404).json({ error: "Session not found." });
    }
    const { rows } = await pool.query(
      `SELECT n.note_id, n.body, n.video_time_ms, n.user_id, rs.group_id, rs.created_by,
              u.display_name, g.owner_id, gm.role,
              COALESCE(
                (
                  SELECT json_agg(
                            json_build_object(
                              'user_id', tu.user_id,
                              'display_name', COALESCE(tu.display_name, 'Unnamed member')
                            )
                            ORDER BY snt.created_at, tu.user_id
                          )
                  FROM session_note_tags snt
                  JOIN users tu ON tu.user_id = snt.user_id
                  WHERE snt.note_id = n.note_id
                ),
                '[]'::json
       ) AS tagged_users
       FROM session_notes n
       JOIN recording_sessions rs ON rs.id = n.session_id
       LEFT JOIN groups g ON g.group_id = rs.group_id
       JOIN users u ON u.user_id = n.user_id
       LEFT JOIN group_members gm
         ON gm.group_id = rs.group_id AND gm.user_id = n.user_id
       WHERE n.session_id = $1 AND n.started_at_ms = $2
       ORDER BY n.video_time_ms, n.note_id`,
      [req.params.id, startedAt]
    );
    res.json({ notes: rows.map((row) => publicNote(row, req.user.id, role)) });
  } catch (err) {
    next(err);
  }
});

// adds a note at a point in one of the session's recordings
recordingsRouter.post("/sessions/:id/notes", requireAuth, async (req, res, next) => {
  const body = String(req.body?.body ?? "").trim();
  const startedAt = Number(req.body?.startedAt);
  const videoTimeMs = Math.round(Number(req.body?.videoTimeMs ?? 0));
  const taggedUsers = Array.isArray(req.body?.taggedUsers) ? req.body.taggedUsers : [];
  
  if (!body || body.length > 500) {
    return res.status(400).json({ error: "Notes must be 1 to 500 characters." });
  }
  if (!Number.isSafeInteger(startedAt) || startedAt <= 0) {
    return res.status(400).json({ error: "Invalid recording." });
  }
  if (!Number.isFinite(videoTimeMs) || videoTimeMs < 0) {
    return res.status(400).json({ error: "Invalid note time." });
  }

  const client = await pool.connect();
  try {
    const role = await getSessionRole(req.params.id, req.user.id);
    if (!role) {
      return res.status(404).json({ error: "Session not found." });
    }
    if (!atLeast(role, "member")) {
      return res.status(403).json({ error: "Viewers can't leave notes." });
    }

    // Ensure all user ids are integers and remove any duplicates to avoid insertion errors
    const uniqueTaggedUsers = [...new Set(taggedUsers.map(id => Number(id)))];
    if (uniqueTaggedUsers.some(id => !Number.isInteger(id) || id <= 0)) {
      return res.status(400).json({ error: "Invalid user ID in taggedUsers" });
    }

    if (uniqueTaggedUsers.length > 0) {
      const groupId = await getGroupIdFromSessionId(req.params.id);
      if (!groupId) {
        return res.status(400).json({ error: "Recordings with tagged users must belong to a session started by a group" });
      }

      // Any role in the group can be tagged
      const { rows } = await pool.query(
        `SELECT user_id FROM group_members WHERE group_id = $1 AND user_id = ANY($2::bigint[])`,
        [groupId, uniqueTaggedUsers]
      );

      if (rows.length !== uniqueTaggedUsers.length) {
        return res.status(403).json({ error: "All tagged users must be members of the group" });
      }
    }

    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO session_notes (session_id, started_at_ms, user_id, body, video_time_ms)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING note_id`,
      [req.params.id, startedAt, req.user.id, body, videoTimeMs]
    );
    const noteId = rows[0].note_id;

    if (uniqueTaggedUsers.length > 0) {
      await client.query(
      `INSERT INTO session_note_tags (note_id, user_id)
       SELECT $1, UNNEST($2::bigint[])
       ON CONFLICT DO NOTHING`,
      [noteId, uniqueTaggedUsers]
      );
    }

    await client.query("COMMIT");
  
    res.status(201).json({ ok: true, noteId });
  } catch (err) {
    await client.query("ROLLBACK");
    next(err);
  } finally {
      client.release();
  }
});

// deletes a note the current user outranks, or one of their own
recordingsRouter.delete("/sessions/:id/notes/:noteId", requireAuth, async (req, res, next) => {
  const noteId = Number(req.params.noteId);
  if (!Number.isInteger(noteId) || noteId <= 0) {
    return res.status(400).json({ error: "Invalid note." });
  }
  try {
    const role = await getSessionRole(req.params.id, req.user.id);
    if (!role) {
      return res.status(404).json({ error: "Session not found." });
    }
    const { rows } = await pool.query(
      `SELECT n.user_id, g.owner_id, gm.role, rs.group_id, rs.created_by
       FROM session_notes n
       JOIN recording_sessions rs ON rs.id = n.session_id
       LEFT JOIN groups g ON g.group_id = rs.group_id
       LEFT JOIN group_members gm
         ON gm.group_id = rs.group_id AND gm.user_id = n.user_id
       WHERE n.note_id = $1 AND n.session_id = $2`,
      [noteId, req.params.id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "Note not found." });
    }
    if (!canDeleteNote(rows[0], req.user.id, role)) {
      return res.status(403).json({ error: "You cannot delete this note." });
    }
    await pool.query(
      "DELETE FROM session_notes WHERE note_id = $1 AND session_id = $2", 
      [noteId, req.params.id]
    );
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Returns list of all comments that the user has been tagged in across recordings and sessions,
// sorted by newest tag first
recordingsRouter.get("/sessions/taggednotes", requireAuth, async (req, res, next) => {
  const rawLimit = Number(req.query.limit);
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 20) : 20;

  const rawOffset = req.query.offset === undefined ? 0 : Number(req.query.offset);
  if (!Number.isInteger(rawOffset) || rawOffset < 0) {
    return res.status(400).json({ error: "Pagination offset must be a non-negative integer" });
  }
  const offset = rawOffset;

  try {
    // Query limits to 20 notes at a time
    const { rows } = await pool.query(
      `SELECT n.note_id,
        n.body,
        n.video_time_ms,
        n.started_at_ms,
        g.group_id,
        g.group_name,
        rs.created_by,
        g.owner_id,
        req_gm.role AS requester_role,
        auth_gm.role AS role,
        snt.user_id AS user_id,
        rs.id AS session_id,
        rs.name AS session_name,
        sr.recording_number,
        COALESCE(NULLIF(author.display_name, ''), 'Unnamed member') AS display_name,
        COALESCE(
          (
            SELECT json_agg(
                      json_build_object(
                        'user_id', tu.user_id,
                        'display_name', COALESCE(NULLIF(tu.display_name, ''), 'Unnamed member')
                      )
                      ORDER BY snt2.created_at, tu.user_id
                    )
            FROM session_note_tags snt2
            JOIN users tu ON tu.user_id = snt2.user_id
            WHERE snt2.note_id = n.note_id
          ),
          '[]'::json
        ) AS tagged_users
      FROM session_note_tags snt
      JOIN session_notes n
        ON n.note_id = snt.note_id
      JOIN users author
        ON author.user_id = n.user_id
      JOIN recording_sessions rs
        ON rs.id = n.session_id
      JOIN groups g
        ON g.group_id = rs.group_id
      JOIN group_members req_gm
        ON req_gm.group_id = g.group_id
      AND req_gm.user_id = snt.user_id
      LEFT JOIN group_members auth_gm
        ON auth_gm.group_id = g.group_id
      AND auth_gm.user_id = n.user_id
      LEFT JOIN session_recordings sr
        ON sr.session_id = n.session_id
      AND sr.started_at_ms = n.started_at_ms
      WHERE snt.user_id = $1
        AND sr.deleted_at IS NULL
      ORDER BY snt.created_at DESC, n.note_id DESC
      LIMIT $2 OFFSET $3`,
      [req.user.id, limit + 1, offset]
    );
    
    let hasMore = false;
    let newOffset = null;
    const results = rows.slice(0, limit);
    if (results.length < rows.length) {
      hasMore = true;
      newOffset = offset + results.length;
    }
    
    res.json({ 
      notes: results.map((result) => ({
        ...publicNote(result, req.user.id, result.requestor_role),
        sessionId: result.session_id,
        sessionName: result.session_name,
        groupId: result.group_id,
        groupName: result.group_name,
        startedAt: Number(result.started_at_ms),
        recordingNumber: result.recording_number
      })),
      pagination: {
        limit: limit,
        offset: offset,
        hasMore: hasMore,
        newOffset: newOffset
      }
    });
  } catch (err) {
    next(err);
  }
});

// schedules a session for one of the user's groups
recordingsRouter.post("/sessions", requireAuth, async (req, res, next) => {
  const groupId = String(req.body?.groupId ?? "").trim();
  const name = String(req.body?.name ?? "").trim();
  const scheduledAt = new Date(req.body?.scheduledAt);

  if (!groupId) {
    return res.status(400).json({ error: "Group is required." });
  }
  if (!name) {
    return res.status(400).json({ error: "Session name is required." });
  }
  if (Number.isNaN(scheduledAt.getTime())) {
    return res.status(400).json({ error: "Session date is invalid." });
  }
  if (scheduledAt.getTime() <= Date.now()) {
    return res.status(400).json({
      error: "Sessions must be scheduled for a future date and time.",
    });
  }

  try {
    const membership = await pool.query(
      `SELECT 1
         FROM group_members
        WHERE group_id = $1
          AND user_id = $2
          AND role = 'admin'`,
      [groupId, req.user.id]
    );

    if (membership.rowCount === 0) {
      return res.status(403).json({
        error: "Only owners and admins can schedule a session.",
      });
    }

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const id = createSessionId();

      try {
        const { rows } = await pool.query(
          `INSERT INTO recording_sessions (
             id, group_id, name, scheduled_at, created_by
           )
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id, group_id, name, scheduled_at,
                     created_at, created_by, status`,
          [id, groupId, name, scheduledAt, req.user.id]
        );

        return res.status(201).json({
          session: publicSession(rows[0]),
        });
      } catch (err) {
        if (err.code !== "23505") throw err;
      }
    }

    res.status(500).json({ error: "Unable to create a unique session ID." });
  } catch (err) {
    next(err);
  }
});

// starts a live session with its creator as the first member
recordingsRouter.post("/sessions/live", requireAuth, async (req, res, next) => {
  const groupId = String(req.body?.groupId ?? "").trim();
  const name = String(req.body?.name ?? "").trim();

  if (!name) {
    return res.status(400).json({ error: "Session name is required." });
  }

  let client;
  try {
    // With a group, only its admins and owner start sessions. Without one,
    // anyone signed in can, and shares the code.
    if (groupId) {
      const membership = await pool.query(
        `SELECT 1
           FROM group_members
          WHERE group_id = $1
            AND user_id = $2
            AND role = 'admin'`,
        [groupId, req.user.id]
      );

      if (membership.rowCount === 0) {
        return res.status(403).json({
          error: "Only owners and admins can create a session.",
        });
      }
    }

    client = await pool.connect();
    await client.query("BEGIN");

    let sessionRow = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const id = createSessionId();

      const { rows } = await client.query(
        `INSERT INTO recording_sessions (
           id, group_id, name, scheduled_at, created_by, status
         )
         VALUES ($1, $2, $3, NOW(), $4, 'active')
         ON CONFLICT (id) DO NOTHING
         RETURNING id, group_id, name, scheduled_at,
                   created_at, created_by, status`,
        [id, groupId || null, name, req.user.id]
      );

      if (rows.length > 0) {
        sessionRow = rows[0];
        break;
      }
    }

    if (!sessionRow) {
      await client.query("ROLLBACK");
      return res.status(500).json({
        error: "Unable to create a unique session ID.",
      });
    }

    await client.query(
      `INSERT INTO recording_session_members (session_id, user_id)
       VALUES ($1, $2)`,
      [sessionRow.id, req.user.id]
    );
    await client.query(
      `INSERT INTO recording_session_participants (session_id, user_id)
       VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [sessionRow.id, req.user.id]
    );
    await client.query("COMMIT");

    res.status(201).json({
      session: publicSession({
        ...sessionRow,
        active_member_count: 1,
        is_joined: true,
      }),
    });
  } catch (err) {
    if (client) await client.query("ROLLBACK");
    next(err);
  } finally {
    client?.release();
  }
});

// joins live sessions or scheduled sessions in their join window
recordingsRouter.post(
  "/sessions/:id/join",
  requireAuth,
  async (req, res, next) => {
    const id = String(req.params.id ?? "").trim();

    if (!SESSION_ID_PATTERN.test(id)) {
      return res.status(400).json({ error: "Session ID is invalid." });
    }

    try {
      const { rows } = await pool.query(
        `SELECT rs.id, rs.group_id, rs.name, rs.scheduled_at,
                rs.created_at, rs.created_by, rs.status,
                gm.role, g.owner_id,
                EXISTS (
                  SELECT 1
                    FROM recording_session_members rsm
                   WHERE rsm.session_id = rs.id
                ) AS has_members
           FROM recording_sessions rs
           LEFT JOIN groups g ON g.group_id = rs.group_id
           LEFT JOIN group_members gm
             ON gm.group_id = rs.group_id AND gm.user_id = $2
          WHERE rs.id = $1
            AND (gm.user_id IS NOT NULL OR rs.group_id IS NULL)`,
        [id, req.user.id]
      );

      if (rows.length === 0) {
        return res.status(404).json({ error: "Session not found." });
      }

      const session = rows[0];
      // Joining a session makes this device one of its cameras, which is
      // exactly what a viewer must not be.
      // Without a group, the code is the invite: anyone signed in who has
      // it joins as a member.
      const joinRole = session.group_id == null
        ? "member"
        : Number(session.owner_id) === Number(req.user.id)
          ? "owner"
          : session.role;
      if (!atLeast(joinRole, "member")) {
        return res.status(403).json({
          error: "Viewers can watch recordings but can't join and record.",
        });
      }
      if (!["active", "scheduled"].includes(session.status)) {
        return res.status(409).json({
          error: "This session is no longer open for joining.",
        });
      }

      // Opens at its start time (not before), and closes if nobody has
      // joined 15 minutes after.
      const joinOpensAt = new Date(session.scheduled_at).getTime();
      const joinClosesAt =
        new Date(session.scheduled_at).getTime() + 15 * 60 * 1000;

      if (session.status === "scheduled" && !session.has_members) {
        if (Date.now() < joinOpensAt) {
          return res.status(409).json({
            error: "This session opens at its start time.",
          });
        }
        if (Date.now() > joinClosesAt) {
          await pool.query(
            `UPDATE recording_sessions
                SET status = 'complete'
              WHERE id = $1
                AND status = 'scheduled'`,
            [id]
          );
          return res.status(409).json({
            error: "This session's join window has closed.",
          });
        }
      }

      await pool.query(
        `INSERT INTO recording_session_members (session_id, user_id)
         VALUES ($1, $2)
         ON CONFLICT (session_id, user_id) DO NOTHING`,
        [id, req.user.id]
      );

      await pool.query(
        `INSERT INTO recording_session_participants (session_id, user_id)
         VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [id, req.user.id]
      );

      if (session.status === "scheduled") {
        await pool.query(
          `UPDATE recording_sessions
              SET status = 'active'
            WHERE id = $1
              AND status = 'scheduled'`,
          [id]
        );
        session.status = "active";
      }

      const { rows: countRows } = await pool.query(
        `SELECT COUNT(*) AS active_member_count
           FROM recording_session_members
          WHERE session_id = $1`,
        [id]
      );

      res.json({
        session: publicSession({
          ...session,
          active_member_count: countRows[0].active_member_count,
          is_joined: true,
        }),
      });
    } catch (err) {
      next(err);
    }
  }
);

// leaves a session without ending it for everyone
recordingsRouter.delete(
  "/sessions/:id/join",
  requireAuth,
  async (req, res, next) => {
    const id = String(req.params.id ?? "").trim();

    if (!SESSION_ID_PATTERN.test(id)) {
      return res.status(400).json({ error: "Session ID is invalid." });
    }

    try {
      const { rows } = await pool.query(
        `SELECT created_by, status
           FROM recording_sessions
          WHERE id = $1`,
        [id]
      );

      if (rows.length === 0) {
        return res.status(404).json({ error: "Session not found." });
      }
      if (Number(rows[0].created_by) === Number(req.user.id)) {
        return res.status(403).json({
          error: "The session creator must end the session.",
        });
      }
      if (rows[0].status !== "active") {
        return res.status(409).json({
          error: "Only live sessions can be left.",
        });
      }

      await pool.query(
        `DELETE FROM recording_session_members
          WHERE session_id = $1
            AND user_id = $2`,
        [id, req.user.id]
      );
      await leaveSessionRoom(id, req.user.id).catch((err) =>
        console.error("Could not update the session's devices:", err));

      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  }
);

// Ends a live session for every connected member. The session's host can,
// and so can the group's admins and owner (say the host never showed up).
recordingsRouter.patch(
  "/sessions/:id/end",
  requireAuth,
  async (req, res, next) => {
    const id = String(req.params.id ?? "").trim();

    if (!SESSION_ID_PATTERN.test(id)) {
      return res.status(400).json({ error: "Session ID is invalid." });
    }

    try {
      const isAdmin = atLeast(await getSessionRole(id, req.user.id), "admin");
      const { rows } = await pool.query(
        `UPDATE recording_sessions
            SET status = 'complete'
          WHERE id = $1
            AND (created_by = $2 OR $3::boolean)
            AND status = 'active'
          RETURNING id, group_id, name, scheduled_at,
                    created_at, created_by, status`,
        [id, req.user.id, isAdmin]
      );

      if (rows.length === 0) {
        const sessionExists = await pool.query(
          `SELECT created_by, status
             FROM recording_sessions
            WHERE id = $1`,
          [id]
        );

        if (sessionExists.rowCount === 0) {
          return res.status(404).json({ error: "Session not found." });
        }
        if (
          Number(sessionExists.rows[0].created_by) !== Number(req.user.id) &&
          !isAdmin
        ) {
          return res.status(403).json({
            error: "Only the session's host or a group admin can end it.",
          });
        }
        return res.status(409).json({
          error: "Only live sessions can be ended.",
        });
      }

      const { rows: memberRows } = await pool.query(
        `SELECT COUNT(*) AS active_member_count,
                BOOL_OR(user_id = $2) AS is_joined
           FROM recording_session_members
          WHERE session_id = $1`,
        [id, req.user.id]
      );

      await closeSessionSocket(id);

      res.json({
        session: publicSession({
          ...rows[0],
          ...memberRows[0],
        }),
      });
    } catch (err) {
      next(err);
    }
  }
);

// Cancels a scheduled session but keeps it in the database. The session's
// creator can, and so can the group's admins and owner.
recordingsRouter.patch(
  "/sessions/:id/cancel",
  requireAuth,
  async (req, res, next) => {
    const id = String(req.params.id ?? "").trim();

    if (!SESSION_ID_PATTERN.test(id)) {
      return res.status(400).json({ error: "Session ID is invalid." });
    }

    try {
      const isAdmin = atLeast(await getSessionRole(id, req.user.id), "admin");
      const { rows } = await pool.query(
        `UPDATE recording_sessions
            SET status = 'cancelled'
          WHERE id = $1
            AND (created_by = $2 OR $3::boolean)
            AND status = 'scheduled'
          RETURNING id, group_id, name, scheduled_at,
                    created_at, created_by, status`,
        [id, req.user.id, isAdmin]
      );

      if (rows.length === 0) {
        const sessionExists = await pool.query(
          `SELECT created_by, status
             FROM recording_sessions
            WHERE id = $1`,
          [id]
        );

        if (sessionExists.rowCount === 0) {
          return res.status(404).json({ error: "Session not found." });
        }
        if (sessionExists.rows[0].status !== "scheduled") {
          return res.status(409).json({
            error: "Only scheduled sessions can be cancelled.",
          });
        }
        return res.status(403).json({
          error: "Only the session's host or a group admin can cancel it.",
        });
      }

      res.json({ session: publicSession(rows[0]) });
    } catch (err) {
      next(err);
    }
  }
);

// Create a new recording session (and host its websocket channel).
recordingsRouter.post("/create", requireAuth, async (req, res, next) => {
  try {
    // TODO: validate body, generate sessionId (crypto.randomUUID()),
    // persist the session, then createSessionSocket(io, sessionId).
    // TODO: return 201 with the new session + how phones should connect.
    const {name} = req.body ?? {};
    if (name !== undefined && typeof name !== "string") {
      return res.status(400).json({error: "name must be a string"});
    }

    const sessionId = crypto.randomUUID();

    const { rows } = await pool.query(`
      INSERT INTO recordings (id, name, status)
      VALUES ($1, $2, 'created')
      RETURNING id, name, status, created_at
      `,
    [sessionId, name ?? null]);

    createRecordingSession(sessionId);

    res.status(200).json({
      session: rows[0],
      connect: {
        sessionId,
        event: EVENTS.JOIN_SESSION
      }
    })
  } catch (err) {
    next(err);
  }
});

// Fetch a session's current info / connected devices.
recordingsRouter.get("/info", requireAuth, async (req, res, next) => {
  try {
    const {sessionId} = req.query;
    if (!sessionId) {
      return res.status(400).json({message: "sessionId is requred."});
    }

    const { rows } = await pool.query(`
      SELECT id, name, status, created_at, started_at, stopped_at, closed_at
      FROM recordings WHERE id = $1`,
    [sessionId]);

    if (rows.length === 0) {
      return res.status(404).json({message: "sessionId not found."})
    }

    const currentSocket = await getRecordingSession(sessionId);

    // ... is spread op to unpack data
    res.status(200).json({ ...rows[0], ...currentSocket})
  } catch (err) {
    next(err);
  }
});

// Update session state (e.g. start/stop recording).
recordingsRouter.patch("/update", requireAuth, async (req, res, next) => {
  try {
    const {sessionId, status} = req.body ?? {};
    if (!sessionId) {
      return res.status(400).json({message: "sessionId is requred."});
    }

    if(!SOCKET_STATUSES.has(status)) {
      return res.status(403).json({message: "requested status is not valid"});
    }

    const timestampCol = status === "recording" ? "started_at" : "stopped_at"

    const { rows } = await pool.query(
      `UPDATE recordings
      SET status = $1, ${timestampCol} = now()
      WHERE id = $2 AND status != 'closed'
      RETURNING id, name, status, started_at, stopped_at`,
      [status, sessionId]
    );

    if (rows.length === 0) {
      return res.status(404).json({message: "sessionId not found."})
    }

    if (status === "recording") {
      startSessionRecording(sessionId);
    } else {
      stopSessionRecording(sessionId);
    }

    res.status(200).json(rows[0])
  } catch (err) {
    next(err);
  }
});

// End a session and tear down its websocket channel.
recordingsRouter.delete("/close", requireAuth, async (req, res, next) => {
  try {
    const {sessionId, status} = req.body ?? {};
    if (!sessionId) {
      return res.status(400).json({message: "sessionId is requred."});
    }

    const {rows} = await pool.query(
      `UPDATE recordings
      SET status = 'closed', closed_at = now()
      WHERE id = $1
      RETURNING id, status, closed_at`,
      [sessionId]
    );
    if (rows.length === 0) {
      return res.status(404).json({message: "sessionId not found."})
    }

    await closeSessionSocket(sessionId);

    res.status(200).json(rows[0]);
  } catch (err) {
    next(err);
  }
});
