// sub2api-package: backend/internal/repository
package repository

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/DATA-DOG/go-sqlmock"
	dbent "github.com/Wei-Shaw/sub2api/ent"
	"github.com/Wei-Shaw/sub2api/internal/service"
	"github.com/lib/pq"
	"github.com/stretchr/testify/require"

	"entgo.io/ent/dialect"
	entsql "entgo.io/ent/dialect/sql"
)

func quotaFixtureKeys() []string {
	return []string{
		"apikey_usage_unsupported_identity", "apikey_quota_exhausted", "apikey_quota_balance_exhausted",
		"apikey_quota_5h_used_percent", "apikey_quota_5h_reset_at",
		"apikey_quota_1d_used_percent", "apikey_quota_1d_reset_at",
		"apikey_quota_7d_used_percent", "apikey_quota_7d_reset_at",
		"apikey_quota_30d_used_percent", "apikey_quota_30d_reset_at",
		"apikey_quota_total_used_percent", "apikey_quota_total_reset_at",
	}
}

func TestUpdateAPIKeyQuotaStateSQLCASAndOutbox(t *testing.T) {
	proxyID := int64(9)
	futureReset := time.Now().UTC().Add(time.Hour).Truncate(time.Second)
	expiresAt := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)

	t.Run("scheduling mutation commits CAS update and outbox atomically", func(t *testing.T) {
		db, mock, err := sqlmock.New()
		require.NoError(t, err)
		t.Cleanup(func() { _ = db.Close() })
		client := dbent.NewClient(dbent.Driver(entsql.OpenDB(dialect.Postgres, db)))
		t.Cleanup(func() { _ = client.Close() })

		mock.ExpectBegin()
		mock.ExpectQuery(`(?s)` + regexp.QuoteMeta("SELECT protocol, host, port") + `.*` + regexp.QuoteMeta("FOR SHARE")).
			WithArgs(proxyID).
			WillReturnRows(sqlmock.NewRows([]string{"protocol", "host", "port", "username", "password", "status"}).
				AddRow("http", "127.0.0.1", 3128, "user", "pass", service.StatusActive))
		mock.ExpectQuery(`(?s)SELECT extra FROM accounts.*FOR NO KEY UPDATE`).
			WillReturnRows(sqlmock.NewRows([]string{"extra"}).AddRow(`{}`))
		payload, err := json.Marshal(map[string]any{
			service.APIKeyQuota5hUsedPercentExtraKey:    100.0,
			service.APIKeyQuota5hResetAtExtraKey:        futureReset.Format(time.RFC3339),
			service.APIKeyQuotaBalanceExhaustedExtraKey: false,
			service.APIKeyQuotaExhaustedExtraKey:        false,
		})
		require.NoError(t, err)
		mock.ExpectExec(`(?s)`+regexp.QuoteMeta("UPDATE accounts SET extra = COALESCE(extra, '{}'::jsonb) || $1::jsonb, expires_at = $2")+`.*`+regexp.QuoteMeta("temp_unschedulable_until = CASE WHEN status = 'active' AND schedulable = TRUE")+`.*`+regexp.QuoteMeta("updated_at = CASE WHEN expires_at IS DISTINCT FROM $2 THEN NOW() ELSE updated_at END WHERE id = $5 AND deleted_at IS NULL AND platform = $6 AND type = $7 AND COALESCE(credentials, '{}'::jsonb) = $8::jsonb AND proxy_id IS NOT DISTINCT FROM $9 AND CASE WHEN BTRIM(COALESCE(extra ->> 'quota_script', '')) = '' THEN '' ELSE COALESCE(extra ->> 'quota_script', '') END = $10")+`.*`+regexp.QuoteMeta("IS DISTINCT FROM COALESCE(extra, '{}'::jsonb)")).
			WithArgs(
				string(payload),
				expiresAt,
				futureReset,
				"apikey_quota_window_exhausted",
				int64(17),
				service.PlatformOpenAI,
				service.AccountTypeAPIKey,
				`{"api_key":"sk-test","base_url":"http://127.0.0.1:8080"}`,
				proxyID,
				"function queryQuota(){return {}}",
			).
			WillReturnResult(sqlmock.NewResult(0, 1))
		mock.ExpectExec(regexp.QuoteMeta("INSERT INTO scheduler_outbox")).
			WithArgs(service.SchedulerOutboxEventAccountChanged, int64(17), nil, nil, sqlmock.AnyArg()).
			WillReturnResult(sqlmock.NewResult(1, 1))
		mock.ExpectCommit()

		repo := newAccountRepositoryWithSQL(client, &recordingSQLExecutor{err: errors.New("must use tx client")}, nil)
		account := &service.Account{
			ID:       17,
			Platform: service.PlatformOpenAI,
			Type:     service.AccountTypeAPIKey,
			Credentials: map[string]any{
				"api_key":  "sk-test",
				"base_url": "http://127.0.0.1:8080",
			},
			ProxyID: &proxyID,
			Proxy: &service.Proxy{
				ID: proxyID, Protocol: "http", Host: "127.0.0.1", Port: 3128,
				Username: "user", Password: "pass", Status: service.StatusActive,
			},
			Extra: map[string]any{
				service.QuotaScriptExtraKey: "function queryQuota(){return {}}",
			},
		}
		applied, err := repo.UpdateAPIKeyQuotaState(context.Background(), account,
			&service.UsageInfo{FiveHour: &service.UsageProgress{Utilization: 100, ResetsAt: &futureReset}}, &expiresAt, nil)
		require.NoError(t, err)
		require.True(t, applied)
		require.NoError(t, mock.ExpectationsWereMet())
	})

	t.Run("scheduler-neutral unsupported memoization skips outbox and preserves updated_at", func(t *testing.T) {
		db, mock, err := sqlmock.New()
		require.NoError(t, err)
		t.Cleanup(func() { _ = db.Close() })
		client := dbent.NewClient(dbent.Driver(entsql.OpenDB(dialect.Postgres, db)))
		t.Cleanup(func() { _ = client.Close() })

		mock.ExpectBegin()
		mock.ExpectExec(`(?s)`+regexp.QuoteMeta("UPDATE accounts SET extra = COALESCE(extra, '{}'::jsonb) || $1::jsonb WHERE id = $2")).
			WithArgs(`{"apikey_usage_unsupported_identity":"hash-1"}`, int64(21), service.PlatformOpenAI, service.AccountTypeAPIKey, `{"api_key":"sk-memo"}`, nil, "").
			WillReturnResult(sqlmock.NewResult(0, 1))
		mock.ExpectCommit()

		repo := newAccountRepositoryWithSQL(client, db, nil)
		applied, err := repo.UpdateAPIKeyQuotaState(context.Background(), &service.Account{
			ID:          21,
			Platform:    service.PlatformOpenAI,
			Type:        service.AccountTypeAPIKey,
			Credentials: map[string]any{"api_key": "sk-memo"},
			Extra:       map[string]any{service.QuotaScriptExtraKey: "   "},
		}, nil, nil, stringPointer("hash-1"))
		require.NoError(t, err)
		require.True(t, applied)
		require.NoError(t, mock.ExpectationsWereMet())
	})

	t.Run("proxy host mismatch rolls back without an update or outbox event", func(t *testing.T) {
		db, mock, err := sqlmock.New()
		require.NoError(t, err)
		t.Cleanup(func() { _ = db.Close() })
		client := dbent.NewClient(dbent.Driver(entsql.OpenDB(dialect.Postgres, db)))
		t.Cleanup(func() { _ = client.Close() })

		mock.ExpectBegin()
		mock.ExpectQuery(`(?s)` + regexp.QuoteMeta("SELECT protocol, host, port") + `.*` + regexp.QuoteMeta("FOR SHARE")).
			WithArgs(proxyID).
			WillReturnRows(sqlmock.NewRows([]string{"protocol", "host", "port", "username", "password", "status"}).
				AddRow("http", "rotated.example", 3128, "user", "pass", service.StatusActive))
		mock.ExpectRollback()

		repo := newAccountRepositoryWithSQL(client, db, nil)
		applied, err := repo.UpdateAPIKeyQuotaState(context.Background(), &service.Account{
			ID: 22, Platform: service.PlatformOpenAI, Type: service.AccountTypeAPIKey,
			Credentials: map[string]any{"api_key": "sk-stale"},
			ProxyID:     &proxyID,
			Proxy:       &service.Proxy{ID: proxyID, Protocol: "http", Host: "old.example", Port: 3128, Username: "user", Password: "pass", Status: service.StatusActive},
		}, nil, &expiresAt, nil)
		require.NoError(t, err)
		require.False(t, applied)

		require.NoError(t, mock.ExpectationsWereMet())
	})
}

func stringPointer(value string) *string { return &value }

func TestQuotaObservationMergesLockedSources(t *testing.T) {
	commitErr := errors.New("commit failed")
	now := time.Now().UTC().Truncate(time.Second)
	reset := now.Add(time.Hour)
	healthy := 10.0
	for _, source := range []string{"balance", "undated window", "dated window", "legacy unknown", "window recovery", "identity conflict", "commit failure", "no change"} {
		t.Run(source, func(t *testing.T) {
			db, mock, err := sqlmock.New()
			require.NoError(t, err)
			t.Cleanup(func() { _ = db.Close() })
			client := dbent.NewClient(dbent.Driver(entsql.OpenDB(dialect.Postgres, db)))
			t.Cleanup(func() { _ = client.Close() })
			account := &service.Account{ID: 31, Platform: service.PlatformOpenAI, Type: service.AccountTypeAPIKey,
				Credentials: map[string]any{"api_key": "fixture"}, Extra: map[string]any{"unrelated": "old snapshot"}}
			usage := &service.UsageInfo{Balance: &healthy}
			current := map[string]any{service.APIKeyQuotaBalanceExhaustedExtraKey: false, service.APIKeyQuotaExhaustedExtraKey: true,
				service.APIKeyQuota5hUsedPercentExtraKey: 100.0, service.APIKeyQuota5hResetAtExtraKey: "", "unrelated": "current"}
			want := map[string]any{service.APIKeyQuotaBalanceExhaustedExtraKey: false, service.APIKeyQuotaExhaustedExtraKey: true,
				service.APIKeyQuota5hUsedPercentExtraKey: 100.0, service.APIKeyQuota5hResetAtExtraKey: ""}
			if source == "balance" || source == "legacy unknown" || source == "window recovery" {
				usage = &service.UsageInfo{FiveHour: &service.UsageProgress{Utilization: 10}}
				want[service.APIKeyQuota5hUsedPercentExtraKey] = 10.0
				if source == "window recovery" {
					want[service.APIKeyQuotaExhaustedExtraKey] = false
				} else {
					want[service.APIKeyQuotaBalanceExhaustedExtraKey] = true
					current[service.APIKeyQuotaBalanceExhaustedExtraKey] = true
					if source == "legacy unknown" {
						delete(current, service.APIKeyQuotaBalanceExhaustedExtraKey)
						want[service.APIKeyQuotaBalanceExhaustedExtraKey] = false
						want[service.APIKeyQuotaExhaustedExtraKey] = false
					}
				}
			}
			if source == "dated window" {
				current[service.APIKeyQuota5hResetAtExtraKey] = reset.Format(time.RFC3339)
				want[service.APIKeyQuota5hResetAtExtraKey] = reset.Format(time.RFC3339)
				want[service.APIKeyQuotaExhaustedExtraKey] = false
			}
			if source == "commit failure" {
				current[service.APIKeyQuotaBalanceExhaustedExtraKey] = true
			}
			mock.ExpectBegin()
			query := mock.ExpectQuery(`(?s)SELECT extra FROM accounts.*COALESCE\(credentials.*FOR NO KEY UPDATE`).
				WithArgs(int64(31), service.PlatformOpenAI, service.AccountTypeAPIKey, `{"api_key":"fixture"}`, nil, "")
			rows := sqlmock.NewRows([]string{"extra"})
			if source != "identity conflict" {
				body, err := json.Marshal(current)
				require.NoError(t, err)
				rows.AddRow(body)
			}
			query.WillReturnRows(rows)
			if source == "identity conflict" {
				mock.ExpectRollback()
			} else {
				body, err := json.Marshal(want)
				require.NoError(t, err)
				update := mock.ExpectExec(`(?s)UPDATE accounts SET extra = .*IS DISTINCT FROM.*`)
				if source == "dated window" {
					update.WithArgs(string(body), reset, "apikey_quota_window_exhausted", int64(31), service.PlatformOpenAI, service.AccountTypeAPIKey, `{"api_key":"fixture"}`, nil, "")
				} else {
					update.WithArgs(string(body), int64(31), service.PlatformOpenAI, service.AccountTypeAPIKey, `{"api_key":"fixture"}`, nil, "")
				}
				if source == "no change" {
					update.WillReturnResult(sqlmock.NewResult(0, 0))
					mock.ExpectRollback()
				} else {
					update.WillReturnResult(sqlmock.NewResult(0, 1))
					mock.ExpectExec("INSERT INTO scheduler_outbox").WillReturnResult(sqlmock.NewResult(1, 1))
					if source == "commit failure" {
						mock.ExpectCommit().WillReturnError(commitErr)
					} else {
						mock.ExpectCommit()
					}
				}
			}
			repo := newAccountRepositoryWithSQL(client, db, nil)
			applied, err := repo.UpdateAPIKeyQuotaState(context.Background(), account, usage, nil, nil)
			if source == "commit failure" {
				require.ErrorIs(t, err, commitErr)
				require.False(t, applied)
			} else {
				require.NoError(t, err)
				require.Equal(t, source != "identity conflict" && source != "no change", applied)
				if applied {
					for key, value := range want {
						require.Equal(t, value, account.Extra[key])
					}
				}
			}
			if !applied {
				require.Equal(t, map[string]any{"unrelated": "old snapshot"}, account.Extra)
				require.Nil(t, account.TempUnschedulableUntil)
			}
			require.NoError(t, mock.ExpectationsWereMet())
		})
	}
}

func TestQuotaBalanceSourceCacheAndReset(t *testing.T) {
	extra := filterSchedulerExtra(map[string]any{service.APIKeyQuotaBalanceExhaustedExtraKey: true})
	require.Equal(t, true, extra[service.APIKeyQuotaBalanceExhaustedExtraKey])
	exec := &recordingSQLExecutor{result: rowsAffectedResult(1)}
	repo := &accountRepository{sql: exec}
	require.NoError(t, repo.ResetQuotaUsedAndClearRateLimitCooldown(context.Background(), 19))
	resetSQL := normalizeSQLWhitespace(exec.execQueries[0])
	require.Contains(t, resetSQL, "- 'apikey_quota_balance_exhausted'")
	require.Contains(t, resetSQL, "left(COALESCE(temp_unschedulable_reason, ''), 13) = 'apikey_quota_'")
}

func TestQuotaAccountEditUsesNativeTransaction(t *testing.T) {
	for _, outcome := range []string{"exhausted", "recovered", "identity reset", "script reset", "explicit expiry", "clear expiry", "native expiry", "outbox failure"} {
		t.Run(outcome, func(t *testing.T) {
			db, mock, err := sqlmock.New()
			require.NoError(t, err)
			t.Cleanup(func() { _ = db.Close() })
			client := dbent.NewClient(dbent.Driver(entsql.OpenDB(dialect.Postgres, db)))
			t.Cleanup(func() { _ = client.Close() })
			oldExpiry := time.Now().UTC().Truncate(time.Second)
			newExpiry, pause := oldExpiry.Add(time.Hour), oldExpiry.Add(2*time.Hour)
			account := &service.Account{ID: 27, Name: "edited", Platform: service.PlatformOpenAI, Type: service.AccountTypeAPIKey,
				Credentials: map[string]any{"api_key": "fixture"}, Extra: map[string]any{
					service.APIKeyQuotaExhaustedExtraKey: true, service.APIKeyUsageUnsupportedIdentityExtraKey: "old", "note": "edited"},
				ExpiresAt: &oldExpiry, Status: service.StatusActive, Schedulable: true, Concurrency: 1, Priority: 1}
			identityUnchanged := outcome != "identity reset"
			quotaPause := outcome == "identity reset" || outcome == "script reset"
			if outcome == "script reset" {
				account.Extra[service.QuotaScriptExtraKey] = "new script"
			}
			if outcome == "explicit expiry" {
				account.ExpiresAt = &pause
			}
			if outcome == "clear expiry" {
				account.ExpiresAt = nil
			}
			current := map[string]any{service.APIKeyQuotaExhaustedExtraKey: outcome == "exhausted", service.APIKeyUsageUnsupportedIdentityExtraKey: "new"}
			body, err := json.Marshal(current)
			require.NoError(t, err)
			reason := "non_quota_pause"
			if quotaPause {
				reason = "apikey_quota_window_exhausted"
			}
			mock.ExpectBegin()
			mock.ExpectQuery(`(?s)SELECT.*extra,.*expires_at,.*temp_unschedulable_until,.*temp_unschedulable_reason.*FOR NO KEY UPDATE`).
				WithArgs(int64(27), service.PlatformOpenAI, service.AccountTypeAPIKey, `{"api_key":"fixture"}`, nil).
				WillReturnRows(sqlmock.NewRows([]string{"identity", "ollama", "proxy", "enabled", "sync", "snapshot", "session", "auto", "usage", "opencode", "go_auto", "go_usage", "models", "metadata", "group_sync_enabled", "extra", "expires_at", "paused_until", "paused_reason"}).
					AddRow(identityUnchanged, false, true, nil, nil, nil, nil, nil, nil, false, nil, nil, nil, nil, nil, body, newExpiry, pause, reason))
			mock.ExpectExec(`(?s)UPDATE .*accounts.*SET.*WHERE .*id.*`).WillReturnResult(sqlmock.NewResult(0, 1))
			mock.ExpectQuery(`(?s)SELECT .* FROM "accounts" WHERE "id" = \$1`).WithArgs(int64(27)).WillReturnRows(updatedAccountRows(27, `{}`))
			outboxErr := errors.New("outbox failed")
			outbox := mock.ExpectExec("INSERT INTO scheduler_outbox")
			if outcome == "outbox failure" {
				outbox.WillReturnError(outboxErr)
				mock.ExpectRollback()
			} else {
				outbox.WillReturnResult(sqlmock.NewResult(1, 1))
				mock.ExpectCommit()
			}
			repo := newAccountRepositoryWithSQL(client, db, nil)
			if outcome == "native expiry" {
				err = repo.UpdateWithAccountBillingSettings(context.Background(), account, service.AccountBillingSettingsUpdate{})
			} else {
				err = repo.UpdateWithAccountBillingSettings(context.Background(), account, service.AccountBillingSettingsUpdate{
					MergeAPIKeyQuotaState: true, PreviousExpiresAt: &oldExpiry,
				})
			}
			if outcome == "outbox failure" {
				require.ErrorIs(t, err, outboxErr)
			} else {
				require.NoError(t, err)
			}
			if outcome == "native expiry" {
				require.Equal(t, true, account.Extra[service.APIKeyQuotaExhaustedExtraKey])
				require.Nil(t, account.TempUnschedulableUntil)
			} else if quotaPause {
				require.NotContains(t, account.Extra, service.APIKeyQuotaExhaustedExtraKey)
				require.Nil(t, account.TempUnschedulableUntil)
			} else {
				require.Equal(t, outcome == "exhausted", account.Extra[service.APIKeyQuotaExhaustedExtraKey])
				require.Equal(t, pause, *account.TempUnschedulableUntil)
				require.Equal(t, "non_quota_pause", account.TempUnschedulableReason)
			}
			if outcome == "native expiry" {
				require.Equal(t, "old", account.Extra[service.APIKeyUsageUnsupportedIdentityExtraKey])
			} else if identityUnchanged {
				require.Equal(t, "new", account.Extra[service.APIKeyUsageUnsupportedIdentityExtraKey])
			} else {
				require.NotContains(t, account.Extra, service.APIKeyUsageUnsupportedIdentityExtraKey)
			}
			switch outcome {
			case "explicit expiry":
				require.Equal(t, pause, *account.ExpiresAt)
			case "clear expiry":
				require.Nil(t, account.ExpiresAt)
			case "native expiry":
				require.Equal(t, oldExpiry, *account.ExpiresAt)
			default:
				require.Equal(t, newExpiry, *account.ExpiresAt)
			}
			require.Equal(t, "edited", account.Extra["note"])
			require.NoError(t, mock.ExpectationsWereMet())
		})
	}
}

func TestUpdateExtraAndBulkUpdateStripNilQuotaKeysAndConditionalPause(t *testing.T) {
	t.Run("UpdateExtra strips nil quota_script and managed keys without leaving JSON null", func(t *testing.T) {
		db, mock, err := sqlmock.New()
		require.NoError(t, err)
		t.Cleanup(func() { _ = db.Close() })
		client := dbent.NewClient(dbent.Driver(entsql.OpenDB(dialect.Postgres, db)))
		t.Cleanup(func() { _ = client.Close() })

		mock.ExpectBegin()
		mock.ExpectExec(`(?s)UPDATE accounts SET extra = \(COALESCE\(extra, '\{\}'::jsonb\) \|\| \$1::jsonb\) - 'quota_script' - 'apikey_usage_unsupported_identity' - 'apikey_quota_exhausted'`).
			WithArgs(sqlmock.AnyArg(), int64(27)).
			WillReturnResult(sqlmock.NewResult(0, 1))
		mock.ExpectExec(regexp.QuoteMeta("INSERT INTO scheduler_outbox")).
			WithArgs(service.SchedulerOutboxEventAccountChanged, int64(27), nil, nil, sqlmock.AnyArg()).
			WillReturnResult(sqlmock.NewResult(1, 1))
		mock.ExpectCommit()

		repo := newAccountRepositoryWithSQL(client, db, nil)
		err = repo.UpdateExtra(context.Background(), 27, map[string]any{
			service.QuotaScriptExtraKey:                    nil,
			service.APIKeyUsageUnsupportedIdentityExtraKey: nil,
			service.APIKeyQuotaExhaustedExtraKey:           nil,
		})
		require.NoError(t, err)
		require.NoError(t, mock.ExpectationsWereMet())
	})

	t.Run("BulkUpdate strips nil quota keys and conditionally clears only apikey_quota_ pauses", func(t *testing.T) {
		exec := &recordingSQLExecutor{result: rowsAffectedResult(2)}
		repo := newAccountRepositoryWithSQL(nil, exec, nil)

		extra := map[string]any{
			service.UpstreamBillingProbeExtraKey: nil,
			service.QuotaScriptExtraKey:          nil,
		}
		for _, key := range quotaFixtureKeys() {
			extra[key] = nil
		}
		rows, err := repo.BulkUpdate(context.Background(), []int64{10, 11}, service.AccountBulkUpdate{
			Credentials: map[string]any{"api_key": "rotated"},
			Extra:       extra,
		})
		require.NoError(t, err)
		require.EqualValues(t, 2, rows)
		require.Len(t, exec.execQueries, 2)

		sqlText := normalizeSQLWhitespace(exec.execQueries[0])
		require.Contains(t, sqlText, "- 'upstream_billing_probe'")
		require.Contains(t, sqlText, "- 'quota_script'")
		for _, key := range quotaFixtureKeys() {
			require.Contains(t, sqlText, "- '"+key+"'")
		}
		require.Contains(t, sqlText, "temp_unschedulable_until = CASE WHEN left(COALESCE(temp_unschedulable_reason, ''), 13) = 'apikey_quota_' THEN NULL ELSE temp_unschedulable_until END")
		require.Contains(t, sqlText, "temp_unschedulable_reason = CASE WHEN left(COALESCE(temp_unschedulable_reason, ''), 13) = 'apikey_quota_' THEN NULL ELSE temp_unschedulable_reason END")
		require.Contains(t, sqlText, "WHERE id = ANY($3) AND deleted_at IS NULL")
		require.Len(t, exec.execArgs[0], 3)
		require.True(t, strings.Contains(normalizeSQLWhitespace(exec.execQueries[1]), "INSERT INTO scheduler_outbox"))
	})
}

func TestProxyAndCredentialIdentityQuotaCleanup(t *testing.T) {
	ctx := context.Background()
	setup := func(t *testing.T) (*accountRepository, sqlmock.Sqlmock) {
		t.Helper()
		db, mock, err := sqlmock.New()
		require.NoError(t, err)
		client := dbent.NewClient(dbent.Driver(entsql.OpenDB(dialect.Postgres, db)))
		t.Cleanup(func() {
			require.NoError(t, mock.ExpectationsWereMet())
			_ = client.Close()
		})
		return newAccountRepositoryWithSQL(client, db, nil), mock
	}
	keys := pq.Array(quotaFixtureKeys())
	prefix := regexp.QuoteMeta("left(COALESCE(temp_unschedulable_reason, ''), 13) = 'apikey_quota_'")
	cleanup := `UPDATE accounts SET extra = extra - \$1::text\[\], temp_unschedulable_until = CASE WHEN ` + prefix +
		` THEN NULL .*temp_unschedulable_reason = CASE WHEN ` + prefix +
		` THEN NULL .*WHERE type = 'apikey' AND deleted_at IS NULL AND \(extra \?\| \$1::text\[\] OR ` + prefix + `\) AND `

	t.Run("proxy rows close before the outbox", func(t *testing.T) {
		repo, mock := setup(t)
		mock.ExpectBegin()
		mock.ExpectQuery(cleanup+`proxy_id = \$2 RETURNING id`).WithArgs(keys, int64(9)).
			WillReturnRows(sqlmock.NewRows([]string{"id"}).AddRow(20).AddRow(15)).RowsWillBeClosed()
		mock.ExpectExec("INSERT INTO scheduler_outbox").
			WithArgs(service.SchedulerOutboxEventAccountBulkChanged, nil, nil, []byte(`{"account_ids":[15,20]}`)).
			WillReturnResult(sqlmock.NewResult(1, 1))
		mock.ExpectCommit()
		tx, err := repo.client.Tx(ctx)
		require.NoError(t, err)
		ids, err := clearProxyAPIKeyQuotaState(ctx, tx, 9)
		require.NoError(t, err)
		require.Equal(t, []int64{20, 15}, ids)
		require.NoError(t, enqueueProxyProbeAccountChanges(ctx, tx, ids))
		require.NoError(t, tx.Commit())
	})

	t.Run("a proxy row error aborts cleanup", func(t *testing.T) {
		repo, mock := setup(t)
		failure := errors.New("quota row failed")
		mock.ExpectBegin()
		mock.ExpectQuery(cleanup+`proxy_id = \$2 RETURNING id`).WithArgs(keys, int64(9)).
			WillReturnRows(sqlmock.NewRows([]string{"id"}).AddRow(15).RowError(0, failure)).RowsWillBeClosed()
		mock.ExpectRollback()
		tx, err := repo.client.Tx(ctx)
		require.NoError(t, err)
		_, err = clearProxyAPIKeyQuotaState(ctx, tx, 9)
		require.ErrorIs(t, err, failure)
		require.NoError(t, tx.Rollback())
	})

	t.Run("expiry checks the current target including null", func(t *testing.T) {
		repo, mock := setup(t)
		ids := []int64{31, 32}
		backup := int64(88)
		for _, target := range []*int64{nil, &backup} {
			mock.ExpectExec(cleanup+`proxy_id IS NOT DISTINCT FROM \$2 AND id = ANY\(\$3\)`).
				WithArgs(keys, target, pq.Array(ids)).WillReturnResult(sqlmock.NewResult(0, 2))
			require.NoError(t, clearSwitchedProxyAPIKeyQuotaState(ctx, repo.sql, ids, target))
		}
	})

	for _, name := range []string{"changed", "same", "no fallback", "reversal failed", "cleanup failed", "context tx", "bound tx", "outbox failed"} {
		t.Run("revert/"+name, func(t *testing.T) {
			repo, mock := setup(t)
			var caller *dbent.Tx
			callCtx := ctx
			mock.ExpectBegin()
			if name == "context tx" || name == "bound tx" {
				var err error
				caller, err = repo.client.Tx(ctx)
				require.NoError(t, err)
				if name == "context tx" {
					callCtx = dbent.NewTxContext(ctx, caller)
					repo.sql = nil
				} else {
					repo = newAccountRepositoryWithSQL(caller.Client(), caller, nil)
				}
			}
			const id int64 = 51
			rows := sqlmock.NewRows([]string{"changed"})
			if name != "no fallback" {
				rows.AddRow(name != "same")
			}
			mock.ExpectQuery(regexp.QuoteMeta("SELECT proxy_id IS DISTINCT FROM proxy_fallback_origin_id FROM accounts WHERE id = $1 AND proxy_fallback_origin_id IS NOT NULL AND deleted_at IS NULL FOR UPDATE")).
				WithArgs(id).WillReturnRows(rows).RowsWillBeClosed()
			var wantErr error
			if name == "no fallback" {
				wantErr = service.ErrAccountNotInFallback
			} else {
				revert := mock.ExpectExec(`UPDATE accounts SET .*proxy_id=proxy_fallback_origin_id, proxy_fallback_origin_id=NULL`).WithArgs(id)
				if name == "reversal failed" {
					wantErr = errors.New(name)
					revert.WillReturnError(wantErr)
				} else {
					revert.WillReturnResult(sqlmock.NewResult(0, 1))
				}
			}
			if wantErr == nil && name != "same" {
				clear := mock.ExpectExec(cleanup+`id = \$2$`).WithArgs(keys, id)
				if name == "cleanup failed" {
					wantErr = errors.New(name)
					clear.WillReturnError(wantErr)
				} else {
					clear.WillReturnResult(sqlmock.NewResult(0, 1))
				}
			}
			if wantErr != nil {
				mock.ExpectRollback()
			} else {
				if caller == nil {
					mock.ExpectCommit()
				}
				outbox := mock.ExpectExec("INSERT INTO scheduler_outbox").
					WithArgs(service.SchedulerOutboxEventAccountChanged, id, nil, nil, sqlmock.AnyArg())
				if name == "outbox failed" {
					outbox.WillReturnError(errors.New(name))
				} else {
					outbox.WillReturnResult(sqlmock.NewResult(1, 1))
				}
			}
			require.ErrorIs(t, repo.RevertProxyFallback(callCtx, id), wantErr)
			if caller != nil {
				mock.ExpectRollback()
				require.NoError(t, caller.Rollback())
			}
		})
	}

	t.Run("one credential update with two arguments and transactional outbox", func(t *testing.T) {
		repo, mock := setup(t)
		value, err := pq.StringArray(quotaFixtureKeys()).Value()
		require.NoError(t, err)
		changed := `type = 'apikey' AND credentials IS DISTINCT FROM \$1::jsonb`
		update := `UPDATE accounts SET credentials = \$1::jsonb, extra = \(CASE .*ELSE extra END\) - CASE WHEN ` + changed +
			regexp.QuoteMeta(" THEN '"+value.(string)+"'::text[] ELSE ARRAY[]::text[] END, ") +
			"temp_unschedulable_until = CASE WHEN " + changed + " AND " + prefix + " THEN NULL ELSE temp_unschedulable_until END, " +
			"temp_unschedulable_reason = CASE WHEN " + changed + " AND " + prefix + ` THEN NULL ELSE temp_unschedulable_reason END, .*WHERE id = \$2 AND deleted_at IS NULL`
		for _, fail := range []bool{false, true} {
			mock.ExpectBegin()
			mock.ExpectExec(update).WithArgs(`{"api_key":"rotated"}`, int64(61)).WillReturnResult(sqlmock.NewResult(0, 1))
			outbox := mock.ExpectExec("INSERT INTO scheduler_outbox").WithArgs(service.SchedulerOutboxEventAccountChanged, int64(61), nil, nil, sqlmock.AnyArg())
			var wantErr error
			if fail {
				wantErr = errors.New("outbox failure")
				outbox.WillReturnError(wantErr)
				mock.ExpectRollback()
			} else {
				outbox.WillReturnResult(sqlmock.NewResult(1, 1))
				mock.ExpectCommit()
			}
			require.ErrorIs(t, repo.UpdateCredentials(ctx, 61, map[string]any{"api_key": "rotated"}), wantErr)
		}
	})
}
