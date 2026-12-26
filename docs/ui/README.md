# Dashboard design reference

Open [the prototype](deploy-manager-prototype/index.html) from a local checkout
in a browser. It runs offline without a build, server, or sign-in. All actions
use sample data in memory. Reload the page or choose **Reset demo** from the
administrator menu to restore the original state.

The [design language](design-language.md) describes the proposed palette,
typography, spacing, components, and interactions. The prototype shows how
those choices work together. The [agreed design](../design.md) remains the
source of product requirements, and [web/](../../web/) contains the application
frontend.

## Walkthrough

| Start here | Try this | What to look for |
| --- | --- | --- |
| **Projects** | Press `/` to search, filter by status, then switch between grid and list. | Compare how quickly you can identify a repository, its Git target, and its current state. |
| **Orbit Status** | Compare **Live release** with the failed attempt, then open its log. | The failed fetch leaves the previously published commit live. |
| **Prism UI** | Deploy manually while paused, then resume automation. | A manual deployment leaves automation paused. Resume clears the pause and requests the latest branch tip. |
| **Atlas Docs → History** | Roll back to an older commit. Compare temporary and permanent rollback, resetting the demo between runs. | Both keep the configured branch. Permanent rollback also pauses automatic publication. |
| **Activity** | Filter by project and result. | Follow an attempt from the cross-project list to its log. |
| **SSH keys** and **Storage** | Inspect a key’s assigned projects and compare Git and Git LFS cache usage. | See which details are visible across projects without opening each one. |

Switch themes and narrow the browser window to compare the three-, two-, and
single-column layouts. Check that status labels remain readable alongside
commit IDs and paths in both themes.

## Applying the design

The sample cards combine one repository and one destination. In the
[product vocabulary](../../GLOSSARY.md), a **project** can have several
**deployments**, each with its own target and destination. A **release** is
a successfully published version of a deployment.

Keep three questions distinct when adapting a card or detail view:

- **What is live?** Show the published commit for the selected destination.
- **What happened last?** Show the latest attempt and link to its log, even
  when it failed and the live commit did not change.
- **Will pushes publish automatically?** Show the pause state for that branch
  deployment. Other deployments in the project can still update independently.

The demo simulates immediate outcomes. In the application, resume queues a
deployment, and rollback can fail. Follow the [rollback and pause rules](../design.md#branch-rollback-and-paused-automation)
when presenting pending or failed operations.

## Preserved files

The [prototype directory](deploy-manager-prototype/) contains the unpacked
snapshot. Keep its HTML, scripts, stylesheet, and local fonts together with
the [font license](deploy-manager-prototype/OFL.txt) and
[icon license](deploy-manager-prototype/lucide-license.txt).
