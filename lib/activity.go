package lib

import (
	"database/sql"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type jobStatus string

const (
	jobQueued     jobStatus = "queued"
	jobRunning    jobStatus = "running"
	jobFailed     jobStatus = "failed"
	jobSucceeded  jobStatus = "succeeded"
	jobNoop       jobStatus = "noop"
	jobSuperseded jobStatus = "superseded"
)

type activityFilter struct {
	project, beforeID string
	result            jobStatus
	beforeTime        int64
	limit             int
}

func parseActivityFilter(raw string) (activityFilter, bool) {
	f := activityFilter{limit: 25}
	params, err := url.ParseQuery(raw)
	if err != nil {
		return f, false
	}
	for key, values := range params {
		if len(values) != 1 {
			return f, false
		}
		value := values[0]
		switch key {
		case "project":
			if !validProjectID(value) {
				return f, false
			}
			f.project = strings.ToLower(value)
		case "result":
			switch status := jobStatus(value); status {
			case jobQueued, jobRunning, jobFailed, jobSucceeded, jobNoop, jobSuperseded:
				f.result = status
			default:
				return f, false
			}
		case "limit":
			f.limit, err = strconv.Atoi(value)
			if err != nil || f.limit < 1 || f.limit > 100 || strconv.Itoa(f.limit) != value {
				return f, false
			}
		case "cursor":
			ts, id, ok := strings.Cut(value, ":")
			f.beforeTime, err = strconv.ParseInt(ts, 10, 64)
			if !ok || err != nil || f.beforeTime < 0 || strconv.FormatInt(f.beforeTime, 10) != ts || !validID(id) || strings.ToLower(id) != id {
				return f, false
			}
			f.beforeID = id
		default:
			return f, false
		}
	}
	return f, true
}

type activityJob struct {
	ID             string    `json:"id"`
	ProjectID      string    `json:"projectId"`
	ProjectName    string    `json:"projectName"`
	DeploymentID   string    `json:"deploymentId"`
	DeploymentName string    `json:"deploymentName"`
	Commit         string    `json:"commit"`
	Status         jobStatus `json:"status"`
	Force          bool      `json:"force"`
	CreatedAt      time.Time `json:"createdAt"`
	UpdatedAt      time.Time `json:"updatedAt"`
}

type activityPage struct {
	Jobs       []activityJob `json:"jobs"`
	NextCursor string        `json:"nextCursor,omitempty"`
}

func (a *App) activity(w http.ResponseWriter, r *http.Request) {
	if !a.projectAuthorized(w, r, false) {
		return
	}
	f, ok := parseActivityFilter(r.URL.RawQuery)
	if !ok {
		writeOutcomeError(w, http.StatusBadRequest, "request.invalid", "Invalid activity filters.")
		return
	}
	page := activityPage{Jobs: make([]activityJob, 0, f.limit)}
	rows, err := a.db.QueryContext(r.Context(), `
		SELECT j.id,p.id,p.name,d.id,d.name,j.commit_id,j.status,j.force_redeploy,j.created_at,j.updated_at
		FROM deployment_jobs j JOIN deployments d ON d.id=j.deployment_id JOIN projects p ON p.id=d.project_id
		WHERE (?1='' OR p.id=?1) AND (?2='' OR j.status=?2)
		  AND (?3='' OR (j.created_at,j.id)<(?4,?3))
		ORDER BY j.created_at DESC,j.id DESC LIMIT ?5`, f.project, f.result, f.beforeID, f.beforeTime, f.limit+1)
	if err != nil {
		writeOutcomeError(w, http.StatusInternalServerError, "service.internal_error", "Operation could not be completed.")
		return
	}
	defer rows.Close()
	for rows.Next() {
		if len(page.Jobs) == f.limit {
			last := page.Jobs[f.limit-1]
			page.NextCursor = strconv.FormatInt(last.CreatedAt.UnixNano(), 10) + ":" + last.ID
			break
		}
		var job activityJob
		var created, updated int64
		if err := rows.Scan(&job.ID, &job.ProjectID, &job.ProjectName, &job.DeploymentID, &job.DeploymentName, &job.Commit, &job.Status, &job.Force, &created, &updated); err != nil {
			writeOutcomeError(w, http.StatusInternalServerError, "service.internal_error", "Operation could not be completed.")
			return
		}
		job.CreatedAt = time.Unix(0, created).UTC()
		job.UpdatedAt = time.Unix(0, updated).UTC()
		page.Jobs = append(page.Jobs, job)
	}
	if rows.Err() != nil {
		writeOutcomeError(w, http.StatusInternalServerError, "service.internal_error", "Operation could not be completed.")
		return
	}
	writeOutcome(w, http.StatusOK, "activity.listed", "Activity loaded.", page)
}

func (a *App) activityLog(w http.ResponseWriter, r *http.Request) {
	if !a.projectAuthorized(w, r, false) {
		return
	}
	id := r.PathValue("id")
	if !validID(id) || r.URL.RawQuery != "" {
		writeOutcomeError(w, http.StatusBadRequest, "request.invalid", "Invalid job request.")
		return
	}
	var log string
	err := a.db.QueryRowContext(r.Context(), `SELECT log FROM deployment_jobs WHERE id=?`, strings.ToLower(id)).Scan(&log)
	switch err {
	case sql.ErrNoRows:
		writeOutcomeError(w, http.StatusNotFound, "job.not_found", "Job no longer available.")
	case nil:
		writeOutcome(w, http.StatusOK, "activity.loaded", "Job log loaded.", map[string]string{"log": log})
	default:
		writeOutcomeError(w, http.StatusInternalServerError, "service.internal_error", "Operation could not be completed.")
	}
}
