import 'package:flutter/material.dart';

import 'mentions.dart';

/// The list of people to @mention, shown above the comment box while an
/// "@..." is being typed (see findMentionQuery). Tapping one calls [onPick].
class MentionSuggestions extends StatelessWidget {
  const MentionSuggestions({
    super.key,
    required this.members,
    required this.query,
    required this.onPick,
    required this.ink,
  });

  final List<MentionMember> members;

  /// What's typed after "@", shown in bold in each name.
  final String query;
  final ValueChanged<MentionMember> onPick;

  /// The text color that reads on the sheet behind the list.
  final Color ink;

  @override
  Widget build(BuildContext context) {
    return Container(
      constraints: const BoxConstraints(maxHeight: 240),
      decoration: BoxDecoration(
        color: ink.withValues(alpha: 0.08),
        borderRadius: BorderRadius.circular(14),
      ),
      child: ListView(
        shrinkWrap: true,
        padding: const EdgeInsets.symmetric(vertical: 4),
        children: [
          for (final member in members)
            InkWell(
              key: ValueKey('mention-${member.id}'),
              onTap: () => onPick(member),
              borderRadius: BorderRadius.circular(10),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                child: Row(
                  children: [
                    CircleAvatar(
                      radius: 14,
                      backgroundColor: ink,
                      child: Text(
                        _initials(member.name),
                        style: TextStyle(
                          color: ink.computeLuminance() > 0.5 ? Colors.black : Colors.white,
                          fontSize: 11,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Text.rich(
                        _highlight(member.name, query),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(color: ink, fontSize: 15),
                      ),
                    ),
                  ],
                ),
              ),
            ),
        ],
      ),
    );
  }

  static TextSpan _highlight(String name, String query) {
    final q = query.trim().toLowerCase();
    final at = q.isEmpty ? -1 : name.toLowerCase().indexOf(q);
    if (at == -1) return TextSpan(text: name);
    return TextSpan(children: [
      TextSpan(text: name.substring(0, at)),
      TextSpan(
        text: name.substring(at, at + q.length),
        style: const TextStyle(fontWeight: FontWeight.w800),
      ),
      TextSpan(text: name.substring(at + q.length)),
    ]);
  }

  static String _initials(String name) => name
      .split(RegExp(r'\s+'))
      .where((part) => part.isNotEmpty)
      .take(2)
      .map((part) => part[0].toUpperCase())
      .join();
}

/// A comment's text as spans, its @mentions in [accent] and bold, and the
/// viewer's own ([userId]) on a tint of it, as on the web.
List<InlineSpan> mentionSpans(
  String body,
  List<MentionMember> mentions, {
  required Color accent,
  int? userId,
}) {
  return [
    for (final part in splitMentions(body, mentions))
      if (part.mention == null)
        TextSpan(text: part.text)
      else
        TextSpan(
          text: part.text,
          style: TextStyle(
            color: accent,
            fontWeight: FontWeight.w700,
            backgroundColor:
                part.mention!.id == userId ? accent.withValues(alpha: 0.22) : null,
          ),
        ),
  ];
}
