//note: the jquery .tooltip() plugin only becomes available after DOMContentLoaded
function add_tooltip(el, title){
  return $(el).each(function(){
    bootstrap.Tooltip.getOrCreateInstance(this, {title: title});
  });
}

function a(link, txt){
  return $('<a>').text(txt || link).attr('href', link);
}

function countstr(count){
  return count < 1000 ? count : (count/1000).toFixed(1) + 'k';
}

function formatBytes(bytes, decimals = 2) {
  let i = 0;
  for (i; bytes >= 1000; i++) bytes /= 1000;
  const dm = bytes % 1 === 0 ? 0 : decimals;
  const units = ["B", "KB", "MB", "GB", "TB"];
  return `${bytes.toFixed(dm)}${units[i]}`;
}

// The page came from the browser cache after the cf_clearance cookie expired, so the APIs get a
// Cloudflare challenge that fetch() can not solve. Reload once: then the page gets the challenge.
function reload_for_challenge(res){
  if (res.status != 403 || res.headers.get('cf-mitigated') != 'challenge') return;
  try {
    const last = parseInt(sessionStorage.getItem('challenge-reload') || 0);
    if (Date.now() - last < 60000) return; //reloaded just now: don't loop
    sessionStorage.setItem('challenge-reload', Date.now());
  } catch (e) {
    return; //no storage: can not guard against a loop
  }
  location.reload();
}

function get_url(url){
  return fetch(url).then((res) => {
    if (res.ok) {
      return res;
    }
    reload_for_challenge(res);
    throw new Error(`HTTP ${res.status} for: ${url}`);
  });
}

function get_json(url){
  return get_url(url).then((res) => res.json());
}

function get_text(url){
  return get_url(url).then((res) => res.text());
}

function get_ndjson(url){
  return get_text(url).then(txt => txt.split('\n').filter(x => x.length).map(JSON.parse));
}

function avatar_url(login, size){
  if(size){
    var param = `?size=${size}`;
  }
  if(typeof login === 'number'){
    return `https://avatars.githubusercontent.com/u/${login}${param}`;
  }
  if(login == 'bioc' || login == 'bioc-release') login = 'bioconductor';
  if(login.startsWith('gitlab-')) login = 'gitlab';
  if(login.startsWith('bitbucket-')) login = 'atlassian';
  login = login.replace('[bot]', '');
  return `https://images.r-universe.dev/${login}.png${param}`;
}

function load_github_user_info(){
  var ghuser = window.ghuser; //mapped and preloaded in layout.pug
  //$("#github-user-avatar").attr('src', avatar_url(ghuser, 248));
  /*
  get_text(`https://images.r-universe.dev/${ghuser}.keys`).then(function(res){
    if(res.length){
      $("#github-user-keys").toggleClass("d-none").attr('href', `https://github.com/${ghuser}.keys`);
    }
  });
  */
  return get_json('/api/info/user').then(function(user){
    $("#github-user-name").text(user.name || ghuser);

    if(user.name){
      // use same name->title format as GitHub itself
      if(user.type === 'organization'){
        $("title.default-fallback-title").text(`R packages by ${user.name}`);
      } else {
        $("title.default-fallback-title").text(`R packages by ${ghuser} (${user.name})`);
      }
    }

    $("#github-user-bio").text(user.bio);
    if(user.type === 'user'){
      $("#github-user-github").removeClass("d-none").attr('href', user.url);
    }
    if(user.company){
      $("#github-user-company").toggleClass("d-none").find('.content').text(user.company);
    }
    if(user.location){
      $("#github-user-location").toggleClass("d-none").find('.content').text(user.location);
    }
    if(user.website){
      var blog = user.website.startsWith("http") ? user.website : "https://" + user.website;
      $("#github-user-blog").toggleClass("d-none").find('.content').append(a(blog));
    }
    if(user.followers){
      $("#github-user-followers").toggleClass("d-none").find('.content').text(countstr(user.followers) + " followers");
    }
    $("#github-user-avatar").toggleClass("rounded-circle", user.type == 'user');
  }).catch(function(err){
    $("#github-user-bio").text(err);
  });
}

function add_maintainer_icon(maintainer){
  var item = $("#templatezone .maintainer-item").clone();
  item.find('.maintainer-name').text(maintainer.name)
  if(maintainer.login){
    item.attr('href', 'https://' + maintainer.login + '.r-universe.dev');
    item.find('.maintainer-avatar').attr('src', avatar_url(maintainer.uuid || maintainer.login, 140));
  } else {
    item.attr('target', '_blank').attr('href', 'https://docs.r-universe.dev/publish/metadata.html#how-to-link-a-maintainer-email-addresses-to-a-username-on-r-universe');
    add_tooltip(item.find('.maintainer-avatar'), `<${maintainer.emails}> not associated with any GitHub account.`);
  }
  item.appendTo('#maintainer-list');
}

function load_maintainer_list(){
  get_json('/api/info/maintainers?limit=25').then(function(x){
    x.forEach(function(maintainer){
      if(maintainer.login == universe && maintainer.orcid){
        $("#github-user-orcid").removeClass("d-none").attr('href', 'https://orcid.org/' + maintainer.orcid);
      }
      if(maintainer.login == universe && maintainer.linkedin){
        $("#github-user-linkedin").removeClass("d-none").attr('href', maintainer.linkedin.replace(/^in/, "https://www.linkedin.com/in"));
      }
      if(maintainer.login == universe && maintainer.mastodon){
        var match = maintainer.mastodon.match(/^(@.*)@(.*)$/);
        if(match){
          maintainer.mastodon = `https://${match[2]}/${match[1]}`
        }
        $("#github-user-mastodon").removeClass("d-none").attr('href', maintainer.mastodon);
      }
      if(maintainer.login == universe && maintainer.bluesky){
        var bskylink = maintainer.bluesky.replace(/^@/, 'https://bsky.app/profile/');
        $("#github-user-bluesky").removeClass("d-none").attr('href', bskylink);
      }
      if(maintainer.login == universe && maintainer.emails && maintainer.emails.length){
        $("#github-user-emails").removeClass("d-none").find(".content").append(maintainer.emails.join("<br/>"));
        add_tooltip("#github-user-emails", `Maintainer email address from package descriptions`);
      }
      if(maintainer.login == universe && maintainer.orgs){
        maintainer.orgs.filter(org => org != universe).forEach(org => add_maintainer_icon({login: org, name: org}));
      }
      if(maintainer.login != universe && maintainer.login != 'test'){
        add_maintainer_icon(maintainer);
      };
    });
    $(".maintainer-list-panel").toggleClass("d-none", $("#maintainer-list").children().length == 0);
  });
}

function load_registry_status(){
  const tooltip_success = "Last sync was OK";
  const tooltip_failure = "There was a problem updating the registry. Click to inspect the log files.";
  $("#registry-status-link").attr("href", 'https://github.com/r-universe/' + universe + '/actions/workflows/sync.yml');
  return get_json('/api/info/registry?nocache=4').then(function(last_job){
    if(last_job) {
      const success = last_job.conclusion == 'success';
      add_tooltip($("#registry-status-link").removeClass('d-none'), success ? tooltip_success : tooltip_failure);
      $("#registry-status-link").find("i") .addClass(success ? 'fa-check' : 'fa-exclamation-triangle').addClass(success ? 'text-success' : 'text-danger')
      add_tooltip($("#registry-status-refresh").removeClass('d-none'), 'Check for package updates')
        .click(function(e){
          const link = $(this);
          e.preventDefault();
          var win = window.open("", '_blank');
          win.document.write(`Triggering new sync run for r-universe/${universe}. Please wait...`);
          win.document.close();
          fetch('/api/sync', {
            method: "PATCH"
          }).then(function(sync){
            if(sync.ok){
              return sync.json();
            } else {
              return sync.text().then((err) => {
                throw new Error(`HTTP ${sync.status}: ${err}`);
              });
            }
          }).then(function(output){
            win.location.href = output.html_url;
          }).catch(err => win.document.body.textContent = "ERROR: " + err);
        });
      $("#github-user-universe").append(a(`https://github.com/r-universe/${universe}`, `${universe}`));
      if(!success){
        $("#registry-status-link").attr("href", last_job.html_url);
      }
    } else {
      throw "Failed to get workflow data";
    }
  }).catch(function(err){
    $("#github-user-universe").append("No personal registry");
    $("#github-user-universe-row").addClass("text-secondary");
    console.log(err);
  }).finally(function(e){
    $("#registry-status-spinner").hide();
  });
}

function load_universe_stats(){
  return get_json(`/api/info/summary`).then(function(stats){
    for (const [key, value] of Object.entries(stats)) {
      $(`#github-user-${key} .content`).text(`${value || 0} ${key}`);
      if(!value){
        //links may also appear in main content which may not have been parsed yet
        $(function(){
          $('a[href="/' + key + '"]').addClass("disabled").removeClass("text-dark").addClass("text-secondary");
        });
      }
      if(key == 'filesize'){
        $("#github-user-totalsize").text(`(${formatBytes(value)})`);
      }
    }
  });
}

Date.prototype.getWeek = function() {
  var date = new Date(this.getTime());
  date.setHours(0, 0, 0, 0);
  // Thursday in current week decides the year.
  date.setDate(date.getDate() + 3 - (date.getDay() + 6) % 7);
  // January 4 is always in week 1.
  var week1 = new Date(date.getFullYear(), 0, 4);
  // Adjust to Thursday in week 1 and count number of weeks from date to week1.
  return 1 + Math.round(((date.getTime() - week1.getTime()) / 86400000
                        - 3 + (week1.getDay() + 6) % 7) / 7);
}

Date.prototype.getWeekYear = function() {
  var date = new Date(this.getTime());
  date.setDate(date.getDate() + 3 - (date.getDay() + 6) % 7);
  return date.getFullYear();
}

Date.prototype.yyyymm = function(){
  const wk = this.getWeek();
  return this.getWeekYear() + '-' + (wk < 10 ? '0' + wk : wk);
}

function activity_data(updates){
  const now = new Date();
  const weeks = Array(53).fill(0).map((_, i) => new Date(now - i*604800000)).reverse();
  return weeks.map(function(date){
    var out = {date: date};
    var rec = updates.find(x => x.week == `${date.yyyymm()}`);
    if(rec){
      out.total = rec.total;
      if(rec.packages){
        out.packages = Object.keys(rec.packages);
      }
    }
    return out;
  });
}

function update_searchbox(){
  $("#searchform").on('submit', function(e){
    e.preventDefault();
    var query = $("#searchform input").val().trim();
    if(query){
      window.location = `https://r-universe.dev/search/?q=${encodeURIComponent(query)}`;
    }
  });
  $("#searchform input").on('focus', function(e){
    if(!$(this).val()){
      $(this).val(`universe:${universe} `);
    }
  })
}

function pretty_time_diff(ts){
  var date = new Date(ts);
  var now = new Date();
  var diff_time = now.getTime() - date.getTime();
  var diff_hours = Math.round(diff_time / (1000 * 3600));
  var diff_days = Math.round(diff_hours / 24);
  if(diff_hours < 24){
    return diff_hours + " hours ago"
  } else if(diff_days < 31){
    return diff_days + " days ago";
  } else if (diff_days < 365){
    return Math.round(diff_days / 30) + " months ago";
  } else {
    return Math.round(diff_days / 365) + " years ago";
  }
}

function show_timestamps(){
  $(".package-show-difftime[data-timestamp]").each(function() {
    $(this).text(pretty_time_diff(this.dataset.timestamp));
  });
}

function start_introjs_tour(){
  introJs().setOptions({showProgress: true,showBullets: false}).onchange(function(el) {
    if (el.id === "status") {
      $("#checktable").collapse('show');
    }
  }).start();
}

/* Load sidebar right away: this script is included directly after the sidebar markup,
 * so the sidebar can populate while the main content is still being parsed */
var isdev = window.location.hostname == 'localhost';
window.server = isdev ? 'https://' + universe + '.r-universe.dev' : "";
load_registry_status();
load_universe_stats();
load_maintainer_list();
load_github_user_info();
update_searchbox();

/* Globals that need the full page */
$(function(){
  $(".nocran").toggle(universe != 'cran');
  show_timestamps();
});
