package lib

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

func activityGet(t *testing.T, f *automationFixture, suffix string, status int) string {
	t.Helper()
	req, err := http.NewRequest("GET", f.server.URL+"/api/activity"+suffix, nil)
	if err != nil {
		t.Fatal(err)
	}
	if status != 401 {
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: f.cookie})
	}
	res, err := f.server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body := responseText(res)
	if res.StatusCode != status {
		t.Fatalf("activity%s: got %d, want %d: %s", suffix, res.StatusCode, status, body)
	}
	return body
}

func TestActivityPagesAndRetention(t *testing.T) {
	f := newAutomationFixture(t)
	deployment := f.createBranch(t, "main site")
	// Background cleanup can run while the page fixtures are being inserted.
	when := f.app.cfg.Now().Add(-time.Minute).UnixNano()
	insert := func(n int, status string) string {
		id := fmt.Sprintf("%032x", n)
		_, err := f.app.db.Exec(`INSERT INTO deployment_jobs(id,deployment_id,commit_id,generation,status,log,created_at,updated_at) VALUES(?,?,?,1,?,?,?,?)`, id, deployment, f.initialCommit, status, fmt.Sprintf("stored diagnostic %d", n), when, when)
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	oldest := insert(1, "failed")
	for n := 2; n < 103; n++ {
		insert(n, "noop")
	}
	second := insert(103, "failed")
	first := insert(104, "failed")
	query := "?limit=2&project=" + f.projectID + "&result=failed"
	var latest struct {
		Data struct{ Jobs []struct{ ID, Status string } }
	}
	if err := json.Unmarshal([]byte(activityGet(t, f, "", 200)), &latest); err != nil || len(latest.Data.Jobs) != 25 || latest.Data.Jobs[0].Status != "succeeded" || latest.Data.Jobs[1].ID != first {
		t.Fatalf("default newest-first page: %+v, %v", latest, err)
	}
	page := func(q string, ids ...string) string {
		body := activityGet(t, f, q, 200)
		var result struct {
			Code string
			Data struct {
				Jobs       []struct{ ID, ProjectID, DeploymentID, DeploymentName, Commit, Status string }
				NextCursor string
			}
		}
		if err := json.Unmarshal([]byte(body), &result); err != nil || result.Code != "activity.listed" || result.Data.Jobs == nil || len(result.Data.Jobs) != len(ids) || strings.Contains(body, "stored diagnostic") || strings.Contains(body, `"log"`) {
			t.Fatalf("unexpected page: %s", body)
		}
		for i, j := range result.Data.Jobs {
			if j.ID != ids[i] || j.ProjectID != f.projectID || j.DeploymentID != deployment || j.DeploymentName != "main site" || j.Status != "failed" || j.Commit != f.initialCommit {
				t.Fatalf("job %d: %+v", i, j)
			}
		}
		return result.Data.NextCursor
	}
	cursor := page(query, first, second)
	insert(105, "failed")
	if next := page(query+"&cursor="+url.QueryEscape(cursor), oldest); next != "" {
		t.Fatal("spurious next page")
	}
	page("?project=" + strings.Repeat("0", 32))
	if body := activityGet(t, f, "/"+oldest, 200); !strings.Contains(body, `"log":"stored diagnostic 1"`) {
		t.Fatal(body)
	}
	expired := f.app.cfg.Now().Add(-2 * f.app.cfg.JobRetention).UnixNano()
	if _, err := f.app.db.Exec(`UPDATE deployment_jobs SET created_at=?,updated_at=? WHERE deployment_id=? AND created_at=?`, expired, expired, deployment, when); err != nil {
		t.Fatal(err)
	}
	if err := f.app.cleanupPublications(false); err != nil {
		t.Fatal(err)
	}
	page(query)
	activityGet(t, f, "/"+oldest, 404)
}

func TestActivitySanitizedLog(t *testing.T) {
	f := newAutomationFixture(t)
	id := f.createBranch(t, "fetch failure")
	f.fetchFailureStatus.Store(http.StatusUnauthorized)
	job := f.action(t, id, "deploy", "{}")
	waitForDeploymentJob(t, f.server.Client(), f.server.URL, f.cookie, id, job, "failed")
	body := activityGet(t, f, "/"+job, 200)
	var result struct {
		Code string
		Data struct{ Log string }
	}
	if err := json.Unmarshal([]byte(body), &result); err != nil || result.Code != "activity.loaded" || result.Data.Log == "" || strings.Contains(body, "private-test-secret") || strings.Contains(body, "controlled fetch failure") {
		t.Fatalf("missing or unsanitized failure log: %s", body)
	}
}

func TestActivityAccess(t *testing.T) {
	f := newAutomationFixture(t)
	activityGet(t, f, "", 401)
	activityGet(t, f, "/"+strings.Repeat("a", 32), 401)
	for _, query := range []string{"project=", "project=bad", "result=unknown", "result=noop&result=failed", "limit=0", "limit=101", "limit=2.5", "cursor=oops", "other=yes", "result=%ff"} {
		activityGet(t, f, "?"+query, 400)
	}
}
