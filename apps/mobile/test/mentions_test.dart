import 'package:flutter_test/flutter_test.dart';

import 'package:camerasync_mobile/comments/mentions.dart';

/// The same cases as the web's apps/web/src/components/mentions.test.js.
void main() {
  const rachel = MentionMember(id: 1, name: 'Rachel Hughes');
  const ray = MentionMember(id: 2, name: 'Ray Hu');
  const daniel = MentionMember(id: 3, name: 'Daniel Brooks');
  const sam = MentionMember(id: 4, name: 'Sam Taylor');
  const members = [rachel, ray, daniel, sam];

  group('findMentionQuery', () {
    test('finds the @ the caret is in', () {
      expect(findMentionQuery('hey @ra', 7), const MentionQuery(4, 'ra'));
      expect(findMentionQuery('@', 1), const MentionQuery(0, ''));
      expect(findMentionQuery('@Rachel Hu', 10), const MentionQuery(0, 'Rachel Hu'));
    });

    test('ignores emails, a space straight after @, and text past the caret', () {
      expect(findMentionQuery('mail me@x.com', 13), isNull);
      expect(findMentionQuery('@ ra', 4), isNull);
      expect(findMentionQuery('no mention', 10), isNull);
      expect(findMentionQuery('@ra and more', 3), const MentionQuery(0, 'ra'));
    });

    test('gives up on long searches', () {
      expect(findMentionQuery('@${'a' * 41}', 42), isNull);
    });
  });

  group('filterMembers', () {
    test('ranks name starts, then word starts, then anywhere', () {
      expect(filterMembers(members, 'ra'), [rachel, ray]);
      expect(filterMembers(members, 'hu'), [rachel, ray]);
      expect(filterMembers(members, 'ylo'), [sam]);
      expect(filterMembers(members, 'BROOKS'), [daniel]);
      expect(filterMembers(members, 'zz'), isEmpty);
    });

    test('shows everyone (up to the limit) for a bare @', () {
      final many = [for (var i = 0; i < 20; i++) MentionMember(id: i, name: 'P$i')];
      expect(filterMembers(many, ''), hasLength(maxSuggestions));
    });
  });

  group('insertMention', () {
    test('replaces the search with the name and a space', () {
      expect(insertMention('hey @ra', 4, 7, 'Rachel Hughes'), ('hey @Rachel Hughes ', 19));
    });

    test('keeps the text after the caret without doubling the space', () {
      expect(insertMention('@ra nice', 0, 3, 'Ray Hu'), ('@Ray Hu nice', 8));
    });
  });

  test('activeMentions keeps mentions still in the text, once each', () {
    expect(activeMentions('thanks @Rachel Hughes', [rachel, ray, rachel]), [rachel]);
    expect(activeMentions('thanks', [rachel]), isEmpty);
  });

  group('splitMentions', () {
    test('splits out each mention', () {
      expect(splitMentions('Nice @Ray Hu, see @Rachel Hughes', [rachel, ray]), const [
        CommentPart('Nice '),
        CommentPart('@Ray Hu', ray),
        CommentPart(', see '),
        CommentPart('@Rachel Hughes', rachel),
      ]);
    });

    test('matches the longest name first', () {
      const hunter = MentionMember(id: 9, name: 'Ray Hunter');
      expect(splitMentions('@Ray Hunter', [ray, hunter]), const [CommentPart('@Ray Hunter', hunter)]);
    });

    test('leaves text without mentions alone', () {
      expect(splitMentions('plain @someone', const []), const [CommentPart('plain @someone')]);
      expect(splitMentions('plain @someone', [rachel]), const [CommentPart('plain @someone')]);
    });
  });
}
