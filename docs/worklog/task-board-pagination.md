# Task Assignment Board pagination

An Owner with one assigned List could open `/assign?assignedPage=99` and see “No active Lists.” The Previous link went to page 98, which was also empty.

The shared Board data pipeline now counts filtered rows when a page after page one is empty and retries at the last available page. Assigned Lists, Lists awaiting a name, Draft Lists, and Unassigned Tasks all use this path. Valid requests keep their existing sort order, filters, and page size.

The HTTP regression in `test/assign/workflow.test.ts` failed before the fix because the List was missing, the empty state appeared, and Previous linked to page 98. It passed after the fix with the List visible and no pagination controls for the single page.

## Board navigation follow-up

The Board now builds pagination links from the pages returned by the data query. The HTTP regression starts with all four sections requested at page 99 and follows the Unassigned Tasks Previous link. Before the fix, the URL still requested page 99 for the other three sections. The fixed link keeps Assigned Lists and Awaiting name on page 1, Draft Lists on page 2, and the Tag and Status filters while returning Unassigned Tasks to page 1.
