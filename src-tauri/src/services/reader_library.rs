//! Read-only library queries for the remote reader.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::Serialize;
use sqlx::{Pool, Row, Sqlite};

use crate::db::get_pool;
use crate::services::watchlist::{list_watchlist_episode_rows, list_watchlist_items_with_pool};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LibraryNovel {
    pub site: String,
    pub novel_id: String,
    pub title: String,
    pub author: Option<String>,
    pub translated_chapter_count: u32,
    pub in_watchlist: bool,
    pub new_episode_count: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LibraryChapter {
    pub number: u32,
    pub title: Option<String>,
    pub url: String,
    pub translated: bool,
    pub is_new: bool,
    pub is_viewed: bool,
}

pub async fn list_library_novels() -> Result<Vec<LibraryNovel>, String> {
    list_library_novels_with_pool(get_pool()?).await
}

/// Watchlist works in their saved order, then every other work that has an opened chapter,
/// most recently opened first.
pub async fn list_library_novels_with_pool(
    pool: &Pool<Sqlite>,
) -> Result<Vec<LibraryNovel>, String> {
    let translated_counts: HashMap<(String, String), u32> = sqlx::query(
        "SELECT site, novel_id, COUNT(*) AS translated_count
         FROM completed_chapters
         GROUP BY site, novel_id",
    )
    .fetch_all(pool)
    .await
    .map_err(|error| error.to_string())?
    .into_iter()
    .map(|row| {
        (
            (row.get("site"), row.get("novel_id")),
            row.get::<i64, _>("translated_count") as u32,
        )
    })
    .collect();
    let translated_count = |site: &str, novel_id: &str| {
        translated_counts
            .get(&(site.to_string(), novel_id.to_string()))
            .copied()
            .unwrap_or(0)
    };

    let mut novels: Vec<LibraryNovel> = list_watchlist_items_with_pool(pool)
        .await?
        .into_iter()
        .map(|item| LibraryNovel {
            translated_chapter_count: translated_count(&item.site, &item.novel_id),
            site: item.site,
            novel_id: item.novel_id,
            title: item.title,
            author: item.author,
            in_watchlist: true,
            new_episode_count: item.new_episode_count,
        })
        .collect();
    let listed: HashSet<(String, String)> = novels
        .iter()
        .map(|novel| (novel.site.clone(), novel.novel_id.clone()))
        .collect();

    let opened = sqlx::query(
        "SELECT novels.site, novels.novel_id, novels.title, novels.author
         FROM novels
         INNER JOIN chapters ON chapters.novel_id = novels.id
         GROUP BY novels.id
         ORDER BY MAX(chapters.created_at) DESC, novels.id DESC",
    )
    .fetch_all(pool)
    .await
    .map_err(|error| error.to_string())?;
    for row in opened {
        let site: String = row.get("site");
        let novel_id: String = row.get("novel_id");
        if listed.contains(&(site.clone(), novel_id.clone())) {
            continue;
        }
        let title = row
            .get::<Option<String>, _>("title")
            .filter(|title| !title.trim().is_empty())
            .unwrap_or_else(|| novel_id.clone());
        novels.push(LibraryNovel {
            translated_chapter_count: translated_count(&site, &novel_id),
            site,
            novel_id,
            title,
            author: row.get("author"),
            in_watchlist: false,
            new_episode_count: 0,
        });
    }

    Ok(novels)
}

pub async fn list_library_chapters(
    site: &str,
    novel_id: &str,
) -> Result<Vec<LibraryChapter>, String> {
    list_library_chapters_with_pool(get_pool()?, site, novel_id).await
}

/// Chapters the app knows a URL for: the watchlist table of contents merged with the
/// chapters that were opened before. The watchlist entry wins because it is refreshed
/// from the source site.
pub async fn list_library_chapters_with_pool(
    pool: &Pool<Sqlite>,
    site: &str,
    novel_id: &str,
) -> Result<Vec<LibraryChapter>, String> {
    let translated: HashSet<u32> = sqlx::query(
        "SELECT chapter_number FROM completed_chapters WHERE site = ? AND novel_id = ?",
    )
    .bind(site)
    .bind(novel_id)
    .fetch_all(pool)
    .await
    .map_err(|error| error.to_string())?
    .into_iter()
    .map(|row| row.get::<i64, _>("chapter_number") as u32)
    .collect();

    let mut chapters: BTreeMap<u32, LibraryChapter> = sqlx::query(
        "SELECT chapters.chapter_number, chapters.title, chapters.chapter_url
         FROM chapters
         INNER JOIN novels ON novels.id = chapters.novel_id
         WHERE novels.site = ? AND novels.novel_id = ?",
    )
    .bind(site)
    .bind(novel_id)
    .fetch_all(pool)
    .await
    .map_err(|error| error.to_string())?
    .into_iter()
    .map(|row| {
        let number = row.get::<i64, _>("chapter_number") as u32;
        (
            number,
            LibraryChapter {
                number,
                title: row.get("title"),
                url: row.get("chapter_url"),
                translated: translated.contains(&number),
                is_new: false,
                is_viewed: false,
            },
        )
    })
    .collect();

    for episode in list_watchlist_episode_rows(pool, site, novel_id).await? {
        let opened_title = chapters
            .get(&episode.chapter_number)
            .and_then(|chapter| chapter.title.clone());
        chapters.insert(
            episode.chapter_number,
            LibraryChapter {
                number: episode.chapter_number,
                title: episode.title.or(opened_title),
                url: episode.chapter_url,
                translated: translated.contains(&episode.chapter_number),
                is_new: episode.is_new,
                is_viewed: episode.is_viewed,
            },
        );
    }

    Ok(chapters.into_values().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqlitePoolOptions;

    async fn setup_test_pool() -> Pool<Sqlite> {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .expect("create sqlite memory pool");
        sqlx::query(include_str!("../db/migrations/001_initial.sql"))
            .execute(&pool)
            .await
            .expect("apply initial migration");
        sqlx::query(include_str!("../db/migrations/005_watchlist.sql"))
            .execute(&pool)
            .await
            .expect("apply watchlist migration");
        sqlx::raw_sql(include_str!("../db/migrations/011_watchlist_order.sql"))
            .execute(&pool)
            .await
            .expect("apply watchlist order migration");
        sqlx::raw_sql(include_str!(
            "../db/migrations/012_watchlist_episode_dates.sql"
        ))
        .execute(&pool)
        .await
        .expect("apply watchlist episode dates migration");
        pool
    }

    async fn insert_novel(
        pool: &Pool<Sqlite>,
        site: &str,
        novel_id: &str,
        title: Option<&str>,
    ) -> i64 {
        sqlx::query("INSERT INTO novels (site, novel_id, title) VALUES (?, ?, ?)")
            .bind(site)
            .bind(novel_id)
            .bind(title)
            .execute(pool)
            .await
            .expect("insert novel")
            .last_insert_rowid()
    }

    async fn insert_chapter(pool: &Pool<Sqlite>, novel_row_id: i64, number: u32, created_at: &str) {
        sqlx::query(
            "INSERT INTO chapters (novel_id, chapter_number, chapter_url, title, created_at)
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(novel_row_id)
        .bind(i64::from(number))
        .bind(format!("https://opened.example/{number}"))
        .bind(format!("opened {number}"))
        .bind(created_at)
        .execute(pool)
        .await
        .expect("insert chapter");
    }

    async fn insert_completion(pool: &Pool<Sqlite>, site: &str, novel_id: &str, number: u32) {
        sqlx::query(
            "INSERT INTO completed_chapters (site, novel_id, chapter_number, paragraph_count)
             VALUES (?, ?, ?, 1)",
        )
        .bind(site)
        .bind(novel_id)
        .bind(i64::from(number))
        .execute(pool)
        .await
        .expect("insert completion");
    }

    async fn insert_watchlist_item(
        pool: &Pool<Sqlite>,
        site: &str,
        novel_id: &str,
        sort_order: i64,
    ) {
        sqlx::query(
            "INSERT INTO watchlist_items (site, work_url, novel_id, title, sort_order)
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(site)
        .bind(format!("https://work.example/{novel_id}"))
        .bind(novel_id)
        .bind(format!("watch {novel_id}"))
        .bind(sort_order)
        .execute(pool)
        .await
        .expect("insert watchlist item");
    }

    async fn insert_episode(
        pool: &Pool<Sqlite>,
        site: &str,
        novel_id: &str,
        number: u32,
        is_new: bool,
    ) {
        sqlx::query(
            "INSERT INTO watchlist_episodes (site, novel_id, chapter_number, chapter_url, title, is_new)
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(site)
        .bind(novel_id)
        .bind(i64::from(number))
        .bind(format!("https://toc.example/{number}"))
        .bind(format!("toc {number}"))
        .bind(is_new)
        .execute(pool)
        .await
        .expect("insert watchlist episode");
    }

    #[tokio::test]
    async fn library_lists_watchlist_first_then_opened_works_without_duplicates() {
        let pool = setup_test_pool().await;
        insert_watchlist_item(&pool, "syosetu", "w2", 1).await;
        insert_watchlist_item(&pool, "syosetu", "w1", 0).await;
        // A watchlist work that was also opened must not be listed twice.
        let w1 = insert_novel(&pool, "syosetu", "w1", Some("watch w1")).await;
        insert_chapter(&pool, w1, 1, "2026-01-03 00:00:00").await;
        let older = insert_novel(&pool, "hameln", "older", Some("older")).await;
        insert_chapter(&pool, older, 1, "2026-01-01 00:00:00").await;
        let newer = insert_novel(&pool, "hameln", "newer", None).await;
        insert_chapter(&pool, newer, 1, "2026-01-02 00:00:00").await;
        // Metadata alone, with no opened chapter, gives the reader nothing to open.
        insert_novel(&pool, "hameln", "metadata-only", Some("metadata only")).await;

        let novels = list_library_novels_with_pool(&pool).await.expect("library");
        let ids: Vec<&str> = novels.iter().map(|novel| novel.novel_id.as_str()).collect();
        assert_eq!(ids, vec!["w1", "w2", "newer", "older"]);
        assert!(novels[0].in_watchlist && novels[1].in_watchlist);
        assert!(!novels[2].in_watchlist);
        // A work without a stored title still needs a label to tap.
        assert_eq!(novels[2].title, "newer");
    }

    #[tokio::test]
    async fn translated_counts_are_scoped_to_the_site() {
        let pool = setup_test_pool().await;
        let syosetu = insert_novel(&pool, "syosetu", "shared-id", Some("a")).await;
        insert_chapter(&pool, syosetu, 1, "2026-01-02 00:00:00").await;
        let nocturne = insert_novel(&pool, "nocturne", "shared-id", Some("b")).await;
        insert_chapter(&pool, nocturne, 1, "2026-01-01 00:00:00").await;
        insert_completion(&pool, "syosetu", "shared-id", 1).await;
        insert_completion(&pool, "syosetu", "shared-id", 2).await;

        let novels = list_library_novels_with_pool(&pool).await.expect("library");
        assert_eq!(
            novels
                .iter()
                .map(|novel| (novel.site.as_str(), novel.translated_chapter_count))
                .collect::<Vec<_>>(),
            vec![("syosetu", 2), ("nocturne", 0)]
        );

        let chapters = list_library_chapters_with_pool(&pool, "nocturne", "shared-id")
            .await
            .expect("chapters");
        assert_eq!(chapters.len(), 1);
        assert!(!chapters[0].translated);
    }

    #[tokio::test]
    async fn chapters_merge_the_watchlist_contents_with_opened_chapters() {
        let pool = setup_test_pool().await;
        let novel = insert_novel(&pool, "syosetu", "n1", Some("작품")).await;
        insert_chapter(&pool, novel, 1, "2026-01-01 00:00:00").await;
        insert_chapter(&pool, novel, 2, "2026-01-01 00:00:00").await;
        insert_watchlist_item(&pool, "syosetu", "n1", 0).await;
        insert_episode(&pool, "syosetu", "n1", 2, false).await;
        insert_episode(&pool, "syosetu", "n1", 3, true).await;
        insert_completion(&pool, "syosetu", "n1", 2).await;

        let chapters = list_library_chapters_with_pool(&pool, "syosetu", "n1")
            .await
            .expect("chapters");
        assert_eq!(
            chapters
                .iter()
                .map(|chapter| (
                    chapter.number,
                    chapter.url.as_str(),
                    chapter.translated,
                    chapter.is_new
                ))
                .collect::<Vec<_>>(),
            vec![
                (1, "https://opened.example/1", false, false),
                (2, "https://toc.example/2", true, false),
                (3, "https://toc.example/3", false, true),
            ]
        );
    }
}
