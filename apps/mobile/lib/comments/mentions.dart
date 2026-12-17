// The text side of @mentions in comments, as on the web
// (apps/web/src/components/mentions.js): finding the "@..." being typed,
// narrowing the members to it, inserting the chosen name and finding
// mentions again in a saved comment to highlight them.

/// Someone who can be mentioned, or who a saved comment mentions.
class MentionMember {
  const MentionMember({required this.id, required this.name});

  final int id;
  final String name;

  factory MentionMember.fromJson(Map<String, dynamic> json) => MentionMember(
        id: (json['id'] as num).toInt(),
        name: (json['name'] ?? '').toString(),
      );

  @override
  bool operator ==(Object other) =>
      other is MentionMember && other.id == id && other.name == name;

  @override
  int get hashCode => Object.hash(id, name);
}

/// The "@..." being typed at the caret: [start] is the index of the "@",
/// [query] the text between it and the caret.
class MentionQuery {
  const MentionQuery(this.start, this.query);

  final int start;
  final String query;

  @override
  bool operator ==(Object other) =>
      other is MentionQuery && other.start == start && other.query == query;

  @override
  int get hashCode => Object.hash(start, query);
}

/// The longest search after "@" before the list gives up.
const _maxQuery = 40;

/// The most names the list shows at once.
const maxSuggestions = 6;

/// The "@..." the caret is in, if any. The "@" has to start the text or
/// follow a space (so an email address doesn't count).
MentionQuery? findMentionQuery(String text, int caret) {
  if (caret < 0 || caret > text.length) return null;
  final before = text.substring(0, caret);
  final at = before.lastIndexOf('@');
  if (at == -1) return null;
  if (at > 0 && !RegExp(r'\s').hasMatch(before[at - 1])) return null;
  final query = before.substring(at + 1);
  if (query.length > _maxQuery ||
      query.contains('\n') ||
      query.contains('@') ||
      query.startsWith(RegExp(r'\s'))) {
    return null;
  }
  return MentionQuery(at, query);
}

/// The members matching what's typed, best first: names starting with it,
/// then names with a word starting with it, then names containing it. Case
/// doesn't matter; at most [maxSuggestions].
List<MentionMember> filterMembers(List<MentionMember> members, String query) {
  final q = query.trim().toLowerCase();
  if (q.isEmpty) return members.take(maxSuggestions).toList();
  int rank(String name) {
    final lower = name.toLowerCase();
    if (lower.startsWith(q)) return 0;
    if (lower.split(RegExp(r'\s+')).any((word) => word.startsWith(q))) return 1;
    return lower.contains(q) ? 2 : -1;
  }

  final ranked = <(MentionMember, int)>[
    for (final member in members)
      if (rank(member.name) >= 0) (member, rank(member.name)),
  ];
  // A stable sort, so names keep the server's order within a rank.
  final sorted = [
    for (var r = 0; r <= 2; r++)
      for (final entry in ranked)
        if (entry.$2 == r) entry.$1,
  ];
  return sorted.take(maxSuggestions).toList();
}

/// Replaces the "@query" from [start] to [caret] with "@name " and puts the
/// caret after it. Returns the new text and caret.
(String, int) insertMention(String text, int start, int caret, String name) {
  final inserted = '@$name ';
  var after = text.substring(caret);
  if (after.startsWith(' ')) after = after.substring(1);
  return (text.substring(0, start) + inserted + after, start + inserted.length);
}

/// The picked members still mentioned in the text (their "@name" not
/// deleted), each once: what to send with the comment.
List<MentionMember> activeMentions(String text, List<MentionMember> picked) {
  final seen = <int>{};
  return [
    for (final member in picked)
      if (text.contains('@${member.name}') && seen.add(member.id)) member,
  ];
}

/// A piece of a saved comment: plain text, or a mention of [mention].
class CommentPart {
  const CommentPart(this.text, [this.mention]);

  final String text;
  final MentionMember? mention;

  @override
  bool operator ==(Object other) =>
      other is CommentPart && other.text == text && other.mention == mention;

  @override
  int get hashCode => Object.hash(text, mention);

  @override
  String toString() => mention == null ? text : '[$text]';
}

/// Splits a saved comment into plain text and mentions, for highlighting.
/// Longer names are matched first, so "@Ray Hu" doesn't swallow the start of
/// "@Ray Hunter".
List<CommentPart> splitMentions(String body, List<MentionMember> mentions) {
  if (mentions.isEmpty) return [CommentPart(body)];
  final names = [...mentions]..sort((a, b) => b.name.length.compareTo(a.name.length));
  final parts = <CommentPart>[];
  final plain = StringBuffer();
  var i = 0;
  while (i < body.length) {
    MentionMember? found;
    if (body[i] == '@') {
      for (final m in names) {
        if (m.name.isNotEmpty && body.startsWith(m.name, i + 1)) {
          found = m;
          break;
        }
      }
    }
    if (found != null) {
      if (plain.isNotEmpty) parts.add(CommentPart(plain.toString()));
      plain.clear();
      parts.add(CommentPart('@${found.name}', found));
      i += found.name.length + 1;
    } else {
      plain.write(body[i]);
      i += 1;
    }
  }
  if (plain.isNotEmpty) parts.add(CommentPart(plain.toString()));
  return parts;
}
