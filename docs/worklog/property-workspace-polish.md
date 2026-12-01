# Property workspace usability follow-up

The browser review used three synthetic rental listings and three synthetic viewing requests against a temporary MongoDB. The workflow was search a Dataset, edit a Listing, recover from a rejected edit, and review or confirm a phone Appointment. Both channels still share the existing data and authorization.

| Heuristic | Severity before | Change |
| --- | --- | --- |
| Visibility of status | 3 | Searches show a count. Archive, restore, save, and phone decisions announce their result. |
| Familiar language | 2 | Mapped form labels say Location, Unit type, Rent, and Payment terms. |
| Control and recovery | 2 | Archived listings remain reachable and can be restored. Agenda filters can be cleared. |
| Consistency | 2 | The two screens use the same apply, clear, empty, and feedback patterns. |
| Error prevention | 2 | Required fields and rent examples are visible before submission. |
| Recognition | 3 | Search matches property name, location, and unit type. Calendar dates show appointment counts. |
| Efficiency | 3 | The mobile screen starts with the monthly agenda and keeps the calendar one tap away. |
| Information density | 2 | Listing cards replace decorative bands with a clearer name, location, and cost hierarchy. |
| Error recovery | 3 | Rejected edits retain values, identify invalid controls, and focus a linked error summary. |
| Help | 2 | Contextual guidance explains rent format, image paths, and missing Datasets. |

## Verification

- Typecheck passed. The full suite passed 419 tests across 44 files, and the focused workspace suite passed all four tests. No voice runtime was started.
- In Orca, typing a query and pressing Enter reduced the property list to the expected match. Enter opened the focused Edit link. Submitting invalid rent kept the value and focused the announced summary with a link to the invalid field. Confirming a synthetic phone request focused the success message.
- At 390 px the page had no horizontal overflow and exposed the agenda above the fold. The appointment action was 44 px high. The compact calendar retains an optional horizontal scroll inside the grid at smaller widths.
- The inspected light and dark text pairs exceeded 7.5:1. Control outlines exceeded 3.6:1 and the blue focus ring exceeded 3.2:1 against the tested surfaces. Accessible names and relationships were reviewed in the browser tree. A physical phone and dedicated screen-reader session were outside this local check.

| Screen | Before | After |
| --- | --- | --- |
| Properties, 1310 px | [Screenshot](../screenshots/property-workspace/properties-before.png) | [Screenshot](../screenshots/property-workspace/properties-after.png) |
| Appointments, 390 px | [Screenshot](../screenshots/property-workspace/mobile-before.png) | [Screenshot](../screenshots/property-workspace/mobile-after.png) |
